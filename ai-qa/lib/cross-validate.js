'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ARTIFACT_SCHEMAS, validate } = require('./schemas');
const { findSensitive } = require('./sanitize');
const { describeFinding } = require('./artifact-scan');
const { listFiles, readJson, toPosix } = require('./util');
const { validateManualOperations } = require('./authorized-operations');

const MANUAL_REQUIRED_FILES = [
  'requirements.json',
  'manual-test-cases.json',
  'manual-execution-results.json',
  'browser-observations.json',
  'locator-catalog.json',
  'defects.json',
  'traceability-matrix.json',
  'agent-handoff.json'
];

// Observations through these tools show visible application state (not just an action).
const VERIFYING_TOOLS = new Set(['browser_snapshot', 'browser_take_screenshot', 'browser_verify_visible', 'browser_find', 'browser_get_state']);
const TEXT_EXTENSIONS = new Set(['.json', '.md', '.txt', '.yml', '.yaml', '.jsonl', '.log']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;

function readAudit(dir) {
  const file = path.join(dir, 'audit', 'browser-audit.jsonl');
  if (!fs.existsSync(file)) return { exists: false, entries: [] };
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      entries.push({ malformed: true });
    }
  }
  return { exists: true, entries };
}

function sameMeta(a, b) {
  return JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]])) === JSON.stringify(Object.keys(b).sort().map((k) => [k, b[k]]));
}

/**
 * Full validation of the manual-testing stage output. Returns every problem found
 * (never throws on content problems) so the workflow can publish a precise blocker report.
 */
function validateManualStage({ dir, runContext, maxScenarios = 5, maxBrowserActions = 120, secretValues = [], requireAudit = true, requireQuarantine = false }) {
  const errors = [];
  const warnings = [];
  const data = {};

  // 1. Presence + schema.
  for (const file of MANUAL_REQUIRED_FILES) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) {
      errors.push(`Missing required artifact: ${file}`);
      continue;
    }
    let parsed;
    try {
      parsed = readJson(full);
    } catch (error) {
      errors.push(`${file} is not valid JSON: ${error.message.slice(0, 120)}`);
      continue;
    }
    const result = validate(ARTIFACT_SCHEMAS[file], parsed);
    if (!result.valid) errors.push(...result.errors.map((e) => `${file}: ${e}`));
    else data[file] = parsed;
  }

  // 2. Meta consistency.
  if (runContext) {
    for (const [file, parsed] of Object.entries(data)) {
      if (parsed.meta && !sameMeta(parsed.meta, runContext.meta)) errors.push(`${file}: meta does not match the run context`);
    }
  }

  const requirements = data['requirements.json'];
  const cases = data['manual-test-cases.json'];
  const results = data['manual-execution-results.json'];
  const observations = data['browser-observations.json'];
  const locators = data['locator-catalog.json'];
  const defects = data['defects.json'];
  const matrix = data['traceability-matrix.json'];
  const handoff = data['agent-handoff.json'];

  // 2b. Data operations: only what the issue authorised, and synthetic records must be accounted for.
  if (cases) {
    const operations = validateManualOperations({ cases, results, authorized: runContext ? runContext.authorizedOperations : undefined });
    errors.push(...operations.errors);
    warnings.push(...operations.warnings);
  }

  // 3. Audit log (ground truth for browser activity, written by the guard hook).
  const audit = readAudit(dir);
  const auditCalls = new Map();
  if (requireAudit && !audit.exists) errors.push('audit/browser-audit.jsonl is missing: no independently recorded browser activity');
  for (const entry of audit.entries) {
    if (entry.malformed) errors.push('audit/browser-audit.jsonl contains a malformed line');
    else if (entry.event === 'call') auditCalls.set(entry.seq, { ...entry });
  }
  for (const entry of audit.entries) {
    if (entry.event === 'result' && auditCalls.has(entry.seq)) auditCalls.get(entry.seq).ok = entry.ok;
  }
  if (auditCalls.size > maxBrowserActions) errors.push(`Browser action budget exceeded: ${auditCalls.size} > ${maxBrowserActions}`);

  // 4. Cross-references.
  const reqIds = new Set((requirements?.requirements || []).map((r) => r.id));
  const acByReq = new Map((requirements?.requirements || []).map((r) => [r.id, r.acceptanceCriteria.map((a) => a.id)]));
  const caseIds = new Set((cases?.testCases || []).map((c) => c.id));
  const obsById = new Map((observations?.observations || []).map((o) => [o.id, o]));
  const defectIds = new Set((defects?.defects || []).map((d) => d.id));

  const dupes = (items, label) => {
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item)) errors.push(`Duplicate ${label}: ${item}`);
      seen.add(item);
    }
  };
  if (requirements) dupes(requirements.requirements.map((r) => r.id), 'requirement id');
  if (cases) dupes(cases.testCases.map((c) => c.id), 'test case id');
  if (observations) dupes(observations.observations.map((o) => o.id), 'observation id');
  if (defects) dupes(defects.defects.map((d) => d.id), 'defect id');

  if (cases) {
    if (cases.testCases.length > maxScenarios) errors.push(`Scope exceeded: ${cases.testCases.length} test cases > limit ${maxScenarios}`);
    for (const tc of cases.testCases) {
      for (const id of tc.requirementIds) if (!reqIds.has(id)) errors.push(`${tc.id} references unknown requirement ${id}`);
    }
    if (requirements) {
      const covered = new Set(cases.testCases.flatMap((c) => c.requirementIds));
      for (const req of requirements.requirements) {
        if (!covered.has(req.id) && !req.clarificationRequired) errors.push(`Requirement ${req.id} has no test case and is not flagged clarificationRequired`);
      }
    }
  }

  if (observations) {
    for (const obs of observations.observations) {
      if (!caseIds.has(obs.testCaseId)) errors.push(`${obs.id} references unknown test case ${obs.testCaseId}`);
      const call = auditCalls.get(obs.auditSeq);
      if (requireAudit && !call) errors.push(`${obs.id} cites audit sequence ${obs.auditSeq}, which was never recorded`);
      else if (call && call.tool !== obs.tool) errors.push(`${obs.id} claims tool ${obs.tool} but audit sequence ${obs.auditSeq} was ${call.tool}`);
      else if (call && call.ok === false) errors.push(`${obs.id} cites audit sequence ${obs.auditSeq}, which failed`);
      for (const key of ['snapshotFile', 'screenshotFile']) {
        if (obs[key] && !fs.existsSync(path.join(dir, obs[key]))) errors.push(`${obs.id} references missing file ${obs[key]}`);
      }
    }
  }

  if (results && cases) {
    const executed = new Map();
    for (const exec of results.executions) {
      if (!caseIds.has(exec.testCaseId)) errors.push(`Execution references unknown test case ${exec.testCaseId}`);
      if (executed.has(exec.testCaseId)) errors.push(`Test case ${exec.testCaseId} has more than one execution record`);
      executed.set(exec.testCaseId, exec);

      const evidenceObs = [];
      for (const ev of exec.evidence) {
        if (ev.type === 'observation') {
          if (!ev.observationIds || ev.observationIds.length === 0) errors.push(`${exec.testCaseId}: observation evidence without observationIds`);
          for (const id of ev.observationIds || []) {
            const obs = obsById.get(id);
            if (!obs) errors.push(`${exec.testCaseId}: evidence cites unknown observation ${id}`);
            else {
              if (obs.testCaseId !== exec.testCaseId) errors.push(`${exec.testCaseId}: evidence cites ${id}, which belongs to ${obs.testCaseId}`);
              evidenceObs.push(obs);
            }
          }
        } else {
          if (!ev.path) errors.push(`${exec.testCaseId}: ${ev.type} evidence without path`);
          else if (!fs.existsSync(path.join(dir, ev.path))) errors.push(`${exec.testCaseId}: evidence file missing: ${ev.path}`);
        }
      }

      if (exec.status === 'PASS' || exec.status === 'FAIL') {
        if (evidenceObs.length === 0) errors.push(`${exec.testCaseId}: ${exec.status} requires browser observation evidence`);
        else if (!evidenceObs.some((o) => VERIFYING_TOOLS.has(o.tool))) {
          errors.push(`${exec.testCaseId}: ${exec.status} requires an observation of visible state (snapshot/screenshot/verify)`);
        }
        if (!exec.startedAt || !exec.finishedAt) errors.push(`${exec.testCaseId}: ${exec.status} requires startedAt and finishedAt`);
        if (exec.steps.length === 0) errors.push(`${exec.testCaseId}: ${exec.status} requires step-level actual results`);
        if (!exec.actualResult) errors.push(`${exec.testCaseId}: ${exec.status} requires actualResult`);
      }
      if (exec.status === 'PASS' && exec.steps.some((s) => s.status !== 'PASS')) errors.push(`${exec.testCaseId}: PASS execution contains non-PASS steps`);
      if (exec.status === 'FAIL') {
        if (exec.defectIds.length === 0) errors.push(`${exec.testCaseId}: FAIL requires at least one defect`);
        if (!exec.steps.some((s) => s.status === 'FAIL')) errors.push(`${exec.testCaseId}: FAIL requires at least one failing step`);
      }
      if (exec.status === 'BLOCKED' && !exec.blockedReason) errors.push(`${exec.testCaseId}: BLOCKED requires blockedReason`);
      if (exec.status === 'NOT_EXECUTED' && exec.evidence.length > 0) errors.push(`${exec.testCaseId}: NOT_EXECUTED must not carry evidence`);
      for (const id of exec.defectIds) if (!defectIds.has(id)) errors.push(`${exec.testCaseId} references unknown defect ${id}`);
    }
    for (const id of caseIds) if (!executed.has(id)) errors.push(`Test case ${id} has no execution record (use NOT_EXECUTED explicitly)`);

    const counts = { pass: 0, fail: 0, blocked: 0, notExecuted: 0 };
    for (const exec of results.executions) {
      counts[{ PASS: 'pass', FAIL: 'fail', BLOCKED: 'blocked', NOT_EXECUTED: 'notExecuted' }[exec.status]] += 1;
    }
    const s = results.summary;
    if (s.total !== results.executions.length || s.pass !== counts.pass || s.fail !== counts.fail || s.blocked !== counts.blocked || s.notExecuted !== counts.notExecuted) {
      errors.push('manual-execution-results.json: summary counts do not match the execution records');
    }

    if (defects) {
      for (const defect of defects.defects) {
        for (const id of defect.testCaseIds) {
          const exec = executed.get(id);
          if (!exec) errors.push(`${defect.id} references unknown test case ${id}`);
          else if (exec.status !== 'FAIL') errors.push(`${defect.id} is linked to ${id}, which is ${exec.status} (defects require a FAIL)`);
          else if (!exec.defectIds.includes(defect.id)) errors.push(`${defect.id} is not listed on ${id}'s execution record`);
        }
        for (const id of defect.requirementIds) if (!reqIds.has(id)) errors.push(`${defect.id} references unknown requirement ${id}`);
        for (const ev of defect.evidence) {
          if (ev.type === 'observation') for (const id of ev.observationIds || []) if (!obsById.has(id)) errors.push(`${defect.id} evidence cites unknown observation ${id}`);
          if (ev.path && !fs.existsSync(path.join(dir, ev.path))) errors.push(`${defect.id} evidence file missing: ${ev.path}`);
        }
      }
    }

    if (matrix && cases) {
      const expectedPairs = new Set(cases.testCases.flatMap((c) => c.requirementIds.map((r) => `${r}|${c.id}`)));
      const seenPairs = new Set();
      for (const row of matrix.rows) {
        const key = `${row.requirementId}|${row.testCaseId}`;
        if (!expectedPairs.has(key)) errors.push(`Traceability row ${key} does not correspond to a test case`);
        seenPairs.add(key);
        const exec = executed.get(row.testCaseId);
        if (exec && exec.status !== row.manualStatus) errors.push(`Traceability ${key}: status ${row.manualStatus} differs from execution ${exec.status}`);
        if (exec && JSON.stringify([...row.defectIds].sort()) !== JSON.stringify([...exec.defectIds].sort())) errors.push(`Traceability ${key}: defects differ from execution record`);
        const knownAc = acByReq.get(row.requirementId) || [];
        for (const ac of row.acceptanceCriterionIds) if (!knownAc.includes(ac)) errors.push(`Traceability ${key}: unknown acceptance criterion ${ac}`);
        if (matrix.stage === 'manual' && row.automation.status !== 'PENDING') errors.push(`Traceability ${key}: manual stage must leave automation as PENDING`);
      }
      for (const pair of expectedPairs) if (!seenPairs.has(pair)) errors.push(`Traceability matrix is missing ${pair}`);
    }
  }

  if (locators) {
    for (const loc of locators.locators) {
      const obs = obsById.get(loc.verifiedByObservationId);
      if (!obs) errors.push(`${loc.id} cites unknown observation ${loc.verifiedByObservationId}`);
      else if (!VERIFYING_TOOLS.has(obs.tool)) errors.push(`${loc.id} is "verified" by ${obs.id}, which is not an observation of visible state`);
      if (loc.strategy === 'css' || loc.stability === 'brittle') warnings.push(`${loc.id} uses a ${loc.strategy}/${loc.stability} locator (a dedicated data-testid would improve reliability)`);
    }
  }

  if (handoff) {
    for (const out of handoff.outputs) if (!fs.existsSync(path.join(dir, out))) errors.push(`agent-handoff output missing: ${out}`);
  }

  // 5. Files on disk: screenshots + sensitive-content scan.
  for (const file of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    const ext = path.extname(file).toLowerCase();
    if (ext === '.png') {
      const stat = fs.statSync(file);
      const head = fs.readFileSync(file).subarray(0, 8);
      if (!head.equals(PNG_MAGIC)) errors.push(`${rel} is not a valid PNG`);
      if (stat.size > MAX_SCREENSHOT_BYTES) errors.push(`${rel} exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
    } else if (TEXT_EXTENSIONS.has(ext)) {
      const findings = findSensitive(fs.readFileSync(file, 'utf8'), { secretValues });
      for (const finding of findings) errors.push(`${rel}: sensitive content detected (${finding.type})`);
    } else if (ext !== '' && !['.webm', '.yml'].includes(ext)) {
      warnings.push(`${rel}: unexpected file type ${ext}`);
    }
    if (['.webm', '.zip', '.har', '.trace'].includes(ext)) errors.push(`${rel}: ${ext} artifacts are not permitted (may contain session data)`);
    if (/storage[-_]?state|\.auth|cookies?\./i.test(path.basename(file))) errors.push(`${rel}: authentication state files are not permitted`);
  }

  // 6. The pre-upload quarantine step records which files it had to redact or remove: that means the agent leaked.
  const quarantine = path.join(dir, 'sanitization-report.json');
  if (requireQuarantine && !fs.existsSync(quarantine)) errors.push('sanitization-report.json is missing: the pre-upload quarantine step did not run');
  if (fs.existsSync(quarantine)) {
    try {
      const report = readJson(quarantine);
      // Safe provenance recorded by the quarantine step: detection category + JSON path (never a value).
      const detail = (file) => (report.findings || []).filter((x) => x.file === file).slice(0, 6).map((x) => describeFinding(x).slice(0, 160)).join('; ');
      for (const file of report.redactedFiles || []) errors.push(`${file}: required redaction before upload (the agent wrote sensitive content${detail(file) ? `: ${detail(file)}` : ''})`);
      for (const file of report.removedFiles || []) errors.push(`${file}: removed before upload (forbidden or unknown artifact type${detail(file) ? `: ${detail(file)}` : ''})`);
    } catch {
      errors.push('sanitization-report.json is not valid JSON');
    }
  }

  return { errors, warnings, data, auditCalls: auditCalls.size };
}

module.exports = { validateManualStage, MANUAL_REQUIRED_FILES, VERIFYING_TOOLS, readAudit };
