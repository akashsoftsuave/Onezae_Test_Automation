'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateManualStage } = require('./cross-validate');
const { scanDirectory, uniqueFindings, describeFinding, leafMap } = require('./artifact-scan');
const { redactText } = require('./sanitize');
const { listFiles, readJson, toPosix, writeJson } = require('./util');

/**
 * Deterministic local quality gate for the manual-testing stage, run BEFORE anything is uploaded, plus a
 * bounded, auditable artifact-correction loop.
 *
 * Design rules (each is enforced in code and covered by tests):
 *  - The gate runs the same validator as the CI hard gate, and scans with the REAL configured secret values
 *    (the agent has none, so it can never self-check for them).
 *  - Only errors of a few "form" categories are ever corrected: sensitive PII text in JSON artifacts,
 *    schema shape and summary counts. Evidence, audit, execution outcome, scope and credential leaks are never "corrected".
 *  - A correction session receives SAFE diagnostics only: file, JSON path, error category (never a value).
 *  - After every correction the pipeline PROVES that evidence and outcomes were not touched
 *    (protected fingerprint) and that only the flagged fields changed. Otherwise the pre-correction state is
 *    restored and the stage is INVALID.
 *  - Nothing here disables, bypasses or relaxes the sanitizer or the downstream validation job.
 */

// Detection categories that mean "a credential" (not merely personal data). Never corrected: fail closed.
const CREDENTIAL_CATEGORIES = new Set(['configured-secret', 'anthropic-key', 'github-token', 'github-pat', 'aws-access-key', 'jwt', 'bearer', 'private-key', 'auth-header', 'storage-state']);
const CORRECTABLE_SENSITIVE = new Set(['email', 'phone']);

const SCHEMA_ERROR = /^[a-z-]+\.json: \/\S* /; // "<file>.json: /path message" from the Ajv wrapper

/** @returns {{category: string, correctable: boolean}} */
function classifyMessage(message) {
  if (/is not valid JSON/.test(message)) return { category: 'invalid-json', correctable: false };
  if (/summary counts do not match/.test(message)) return { category: 'summary-counts', correctable: true };
  if (/^Missing required artifact/.test(message)) return { category: 'missing-file', correctable: false };
  if (/audit|browser action budget|never recorded|which failed/i.test(message)) return { category: 'evidence', correctable: false };
  if (/requires (browser observation|an observation|startedAt|step-level|actualResult|at least one)|PASS execution contains|NOT_EXECUTED must|evidence (file|cites)|observation evidence|is "verified" by/.test(message)) return { category: 'evidence', correctable: false };
  if (/meta does not match/.test(message)) return { category: 'meta', correctable: false };
  if (SCHEMA_ERROR.test(message)) return { category: 'schema', correctable: true };
  return { category: 'cross-reference', correctable: false };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

const clip = (text, secrets, n = 240) => redactText(String(text), { secretValues: secrets }).replace(/\s+/g, ' ').slice(0, n);

/**
 * Runs every deterministic check. Never throws for content problems.
 * @returns {{status: 'PASSED'|'INVALID', errors: object[], warnings: string[], counts: object}}
 */
function runArtifactGate({ dir, runContext, secrets = [], maxScenarios, maxBrowserActions, requireAudit = true }) {
  const values = secrets.map((s) => (typeof s === 'string' ? s : s.value));
  const outcome = validateManualStage({
    dir, runContext, maxScenarios: maxScenarios ?? runContext?.limits?.maxScenarios ?? 5,
    maxBrowserActions: maxBrowserActions ?? runContext?.limits?.maxBrowserActions ?? 120, secretValues: values, requireAudit, requireQuarantine: false
  });
  const errors = [];
  for (const message of outcome.errors) {
    if (/: sensitive content detected \(/.test(message)) continue; // replaced by the located scan below
    const { category, correctable } = classifyMessage(message);
    const file = /^([\w./-]+\.(?:json|jsonl|md)): /.exec(message)?.[1];
    errors.push({ category, correctable, ...(file ? { file } : {}), detail: clip(message, values) });
  }
  for (const f of uniqueFindings(scanDirectory(dir, { secrets }))) {
    const credential = CREDENTIAL_CATEGORIES.has(f.category);
    const editable = f.file.endsWith('.json') && !f.file.startsWith('audit/') && f.path.startsWith('$');
    errors.push({
      category: 'sensitive-content', detection: f.category, ...(f.secretName ? { secretName: f.secretName } : {}),
      file: f.file, path: f.path, credential,
      correctable: !credential && CORRECTABLE_SENSITIVE.has(f.category) && editable,
      detail: describeFinding(f)
    });
  }
  return {
    status: errors.length === 0 ? 'PASSED' : 'INVALID',
    errors, warnings: outcome.warnings.map((w) => clip(w, values)),
    counts: { auditedBrowserCalls: outcome.auditCalls }
  };
}

// ------------------------------------------------------------------------------------------------ protection

function readOptionalJson(file) {
  try { return fs.existsSync(file) ? readJson(file) : null; } catch { return null; }
}

/**
 * Everything a correction session must NOT change: browser evidence, execution outcomes, IDs, ordering and
 * cross-references. Free-text fields (titles, step wording, test data) are deliberately NOT part of it — the
 * separate changed-paths check limits which of those may move.
 */
function protectedFingerprint(dir) {
  const fp = { files: {}, ids: {}, executions: null, observations: null, defects: null, traceability: null };
  for (const rel of listFiles(dir).map((f) => toPosix(path.relative(dir, f)))) {
    if (rel.startsWith('audit/') || rel.startsWith('screenshots/')) fp.files[rel] = sha256(fs.readFileSync(path.join(dir, rel)));
  }
  const requirements = readOptionalJson(path.join(dir, 'requirements.json'));
  const cases = readOptionalJson(path.join(dir, 'manual-test-cases.json'));
  const results = readOptionalJson(path.join(dir, 'manual-execution-results.json'));
  const observations = readOptionalJson(path.join(dir, 'browser-observations.json'));
  const defects = readOptionalJson(path.join(dir, 'defects.json'));
  const matrix = readOptionalJson(path.join(dir, 'traceability-matrix.json'));
  fp.ids = {
    requirements: (requirements?.requirements || []).map((r) => [r.id, (r.acceptanceCriteria || []).map((a) => a.id)]),
    testCases: (cases?.testCases || []).map((c) => [c.id, c.requirementIds]),
    defects: (defects?.defects || []).map((d) => d.id)
  };
  if (results) {
    fp.executions = (results.executions || []).map((e) => ({
      testCaseId: e.testCaseId, status: e.status, startedAt: e.startedAt, finishedAt: e.finishedAt, blockedReason: e.blockedReason ? 'set' : null,
      defectIds: e.defectIds, steps: (e.steps || []).map((s) => s.status), evidence: (e.evidence || []).map((v) => [v.type, v.observationIds, v.path])
    }));
  }
  if (observations) fp.observations = (observations.observations || []).map((o) => [o.id, o.testCaseId, o.tool, o.auditSeq, o.snapshotFile, o.screenshotFile]);
  if (defects) fp.defects = (defects.defects || []).map((d) => [d.id, d.severity, d.testCaseIds, d.requirementIds, (d.evidence || []).map((v) => [v.type, v.observationIds, v.path])]);
  if (matrix) fp.traceability = (matrix.rows || []).map((r) => [r.requirementId, r.testCaseId, r.manualStatus, r.defectIds, r.acceptanceCriterionIds]);
  return fp;
}

/** Returns human-readable (value-free) violations; empty when nothing protected changed. */
function compareFingerprints(before, after) {
  const violations = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const rel of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (before.files[rel] !== after.files[rel]) violations.push(`${rel}: browser evidence or audit file was ${before.files[rel] ? (after.files[rel] ? 'modified' : 'removed') : 'added'}`);
  }
  for (const key of ['ids', 'executions', 'observations', 'defects', 'traceability']) {
    if (!same(before[key], after[key])) violations.push(`${key}: protected fields (ids, statuses, timestamps, evidence references) changed`);
  }
  return violations;
}

/** Paths whose value differs between two parsed JSON documents (never the values). */
function changedPaths(beforeJson, afterJson) {
  const a = leafMap(beforeJson);
  const b = leafMap(afterJson);
  const changed = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) if (a.get(key) !== b.get(key)) changed.push(key);
  return changed;
}

/** { file -> original text } for every text file; kept in memory only, so a rejected correction can be reverted. */
function snapshotDir(dir) {
  const snap = new Map();
  for (const f of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, f));
    if (/\.(json|jsonl|md|txt)$/.test(rel)) snap.set(rel, fs.readFileSync(f));
  }
  return snap;
}

function restoreDir(dir, snap) {
  for (const [rel, content] of snap) fs.writeFileSync(path.join(dir, rel), content);
}

function changedPathsByFile(dir, snap, files) {
  const out = {};
  for (const rel of files) {
    const before = snap.get(rel);
    const target = path.join(dir, rel);
    if (!before || !fs.existsSync(target)) { out[rel] = ['(file removed or new)']; continue; }
    try {
      out[rel] = changedPaths(JSON.parse(before.toString('utf8')), JSON.parse(fs.readFileSync(target, 'utf8')));
    } catch {
      out[rel] = ['(unparseable)'];
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ correction loop

function safeDiagnostics(errors) {
  return errors.map((e) => ({ category: e.category, ...(e.detection ? { detection: e.detection } : {}), ...(e.file ? { file: e.file } : {}), ...(e.path ? { path: e.path } : {}), ...(e.category === 'sensitive-content' ? {} : { detail: e.detail }) }));
}

/**
 * Gate -> (bounded) corrections -> final gate. `runCorrection` is injected (the real one starts a separate
 * Claude session without browser tools). Always returns the full, value-free audit history.
 *
 * @param {object} p
 * @param {(ctx: {attempt: number, requestFile: string}) => Promise<{status: string, reason?: string}>} p.runCorrection
 * @param {() => void} [p.afterCorrection] pipeline re-stamps `meta` / re-redacts evidence after each session
 */
async function runGateWithCorrections({ dir, runContext, secrets, maxAttempts = 2, runCorrection, afterCorrection = () => {}, correct = true, requestDir }) {
  const values = secrets.map((s) => (typeof s === 'string' ? s : s.value));
  let gate = runArtifactGate({ dir, runContext, secrets });
  const history = { initial: summarise(gate), attempts: [] };
  let stopReason = null;

  while (gate.status === 'INVALID' && correct && history.attempts.length < maxAttempts) {
    const blocking = gate.errors.filter((e) => !e.correctable);
    if (blocking.length > 0) {
      stopReason = blocking.some((e) => e.credential) ? 'credential-class secret detected: quarantined, not corrected' : `uncorrectable error categories: ${[...new Set(blocking.map((e) => e.category))].join(', ')}`;
      break;
    }
    const attempt = history.attempts.length + 1;
    const snap = snapshotDir(dir);
    const before = protectedFingerprint(dir);
    const flaggedByFile = {};
    for (const e of gate.errors) if (e.file) (flaggedByFile[e.file] ||= new Set()).add(e.path || '*');
    const requestFile = path.join(requestDir || dir, `correction-request-${attempt}.json`);
    writeJson(requestFile, { attempt, maxAttempts, note: 'Safe diagnostics only: file, JSON path and category. Values are intentionally not included.', diagnostics: safeDiagnostics(gate.errors) });

    const session = await runCorrection({ attempt, requestFile });
    afterCorrection();
    fs.rmSync(requestFile, { force: true });

    const violations = compareFingerprints(before, protectedFingerprint(dir));
    const sensitiveOnly = gate.errors.every((e) => e.category === 'sensitive-content');
    const touched = changedPathsByFile(dir, snap, Object.keys(flaggedByFile).filter((f) => f.endsWith('.json')));
    const stray = [];
    // Only the files named in the diagnostics may change at all ...
    for (const rel of snap.keys()) {
      if (!rel.endsWith('.json') || flaggedByFile[rel]) continue;
      const now = path.join(dir, rel);
      let moved = !fs.existsSync(now);
      if (!moved) {
        try { moved = changedPaths(JSON.parse(snap.get(rel).toString('utf8')), JSON.parse(fs.readFileSync(now, 'utf8'))).length > 0; } catch { moved = true; }
      }
      if (moved) stray.push(`${rel}: file not listed in the diagnostics was modified`);
    }
    // ... and, for sensitive-content corrections, only the exact flagged fields inside them.
    if (sensitiveOnly) {
      for (const [file, paths] of Object.entries(touched)) for (const p of paths) if (!flaggedByFile[file].has(p)) stray.push(`${file}: ${p}`);
    }
    const entry = { attempt, sessionStatus: session.status, ...(session.reason ? { sessionReason: clip(session.reason, values, 200) } : {}), changedPaths: touched };
    if (violations.length > 0 || stray.length > 0 || session.status !== 'OK') {
      restoreDir(dir, snap);
      afterCorrection();
      entry.outcome = 'REJECTED';
      entry.rejectedBecause = [...violations, ...stray.map((s) => `unexpected change: ${s}`), ...(session.status !== 'OK' ? [`correction session ${session.status}`] : [])].slice(0, 20);
      history.attempts.push(entry);
      gate = runArtifactGate({ dir, runContext, secrets });
      stopReason = 'a correction was rejected and the original artifacts were restored';
      break;
    }
    gate = runArtifactGate({ dir, runContext, secrets });
    entry.outcome = gate.status === 'PASSED' ? 'FIXED' : 'PARTIAL';
    entry.remaining = summarise(gate);
    history.attempts.push(entry);
  }
  if (gate.status === 'INVALID' && !stopReason) stopReason = correct ? `correction limit reached (${maxAttempts})` : 'corrections were not attempted';

  const report = {
    status: gate.status,
    attemptsUsed: history.attempts.length, maxAttempts,
    ...(stopReason && gate.status === 'INVALID' ? { stopReason } : {}),
    initial: history.initial, attempts: history.attempts,
    final: summarise(gate),
    errors: safeDiagnostics(gate.errors).slice(0, 50),
    note: 'File names, JSON paths and categories only. No sensitive value, and no unredacted artifact content, is recorded here.'
  };
  return { status: gate.status, gate, report };
}

function summarise(gate) {
  const byCategory = {};
  for (const e of gate.errors) byCategory[e.category] = (byCategory[e.category] || 0) + 1;
  return { errors: gate.errors.length, byCategory };
}

module.exports = {
  runArtifactGate, runGateWithCorrections, protectedFingerprint, compareFingerprints, changedPaths, classifyMessage,
  snapshotDir, restoreDir, CREDENTIAL_CATEGORIES
};
