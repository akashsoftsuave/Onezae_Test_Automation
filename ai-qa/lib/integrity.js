'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ARTIFACT_SCHEMAS, validate } = require('./schemas');
const { verifyManifest } = require('./manifest');
const { verifyPatch, collectPatch } = require('./patch-tools');
const { validateAutomationStage } = require('./stage-validate');
const { redactText } = require('./sanitize');
const { readJson, writeJson, REPO_ROOT } = require('./util');

/**
 * Deterministic artifact and code integrity verification, run by the TRUSTED workflow orchestrator before every independent
 * review. The reviewer is read-only and has no general shell, so it can neither re-hash artifacts nor re-run the validators;
 * instead the pipeline does it and hands the reviewer a structured result. Nothing here is ever marked PASS without having
 * actually been verified, and a FAIL blocks the affected stage (the reviewer is not even started on unverified inputs).
 *
 *   ISSUE_CONTEXT         the validated run context exists and carries the run identity
 *   MANUAL_MANIFEST       manifest schema, recorded validation PASS, every file re-hashed, same run
 *   MANUAL_SCHEMAS        every manual artifact validates against its JSON schema and carries this run's identity
 *   AUTOMATION_ARTIFACTS  the automation stage output passes the full automation validator against the real checkout
 *   AUTOMATION_PATCH      the exported automation patch passes the patch security gate (hash recorded)
 *   EXECUTION_ARTIFACTS   execution summary schema + identity, final patch gate, patch identity record, last attempt evidence present
 *   CODE_IDENTITY         the code in the checkout IS the code that was executed: its patch equals final.patch byte for byte,
 *                         and the checkout is the commit the run was started on
 */

const MANUAL_JSON = ['requirements.json', 'manual-test-cases.json', 'manual-execution-results.json', 'browser-observations.json', 'locator-catalog.json', 'defects.json', 'traceability-matrix.json', 'agent-handoff.json'];
const MANUAL_REQUIRED = ['requirements.json', 'manual-test-cases.json', 'manual-execution-results.json'];
const WRITABLE = ['features/', 'pages/', 'step_definitions/', 'utils/'];
const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

const sha256Text = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sameRun = (a, b) => Boolean(a && b) && Number(a.issueNumber) === Number(b.issueNumber) && String(a.runId) === String(b.runId) && String(a.targetModule) === String(b.targetModule);
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

function loadJson(file, problems, label) {
  if (!fs.existsSync(file)) { problems.push(`${label} is missing`); return null; }
  try { return readJson(file); } catch { problems.push(`${label} is not valid JSON`); return null; }
}

function headSha(repoRoot) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(); } catch { return null; }
}

/**
 * @returns {object} an `integrity-verification` document (see the schema). `overall` is PASS only if every check passed.
 */
function verifyIntegrity({ outRoot, repoRoot = REPO_ROOT, runContext, stage = 'review', attempt = 0, secretValues = [], writablePaths = WRITABLE, treeCheck = true }) {
  const checks = [];
  const record = (id, label, problems) => {
    const clean = problems.map((p) => redactText(String(p)).replace(/\s+/g, ' ').slice(0, 200));
    checks.push({ id, label, result: clean.length === 0 ? 'PASS' : 'FAIL', ...(clean.length > 0 ? { detail: clean.slice(0, 4).join('; ').slice(0, 600) } : {}) });
  };
  const meta = runContext && runContext.meta;
  const manualDir = path.join(outRoot, 'manual');
  const autoDir = path.join(outRoot, 'automation');
  const execDir = path.join(outRoot, 'execution');

  // ---- ISSUE_CONTEXT -----------------------------------------------------------------------------------------------
  const issueProblems = [];
  if (!meta || !meta.runId || !meta.issueNumber || !meta.commitSha) issueProblems.push('the run context carries no complete run identity');
  record('ISSUE_CONTEXT', 'Validated issue context and run identity', issueProblems);

  // ---- MANUAL_MANIFEST ---------------------------------------------------------------------------------------------
  const manifestProblems = [];
  const manifest = loadJson(path.join(manualDir, 'artifact-manifest.json'), manifestProblems, 'artifact-manifest.json');
  if (manifest) {
    const verdict = validate('artifact-manifest', manifest);
    if (!verdict.valid) manifestProblems.push(`manifest schema: ${verdict.errors.slice(0, 2).join(', ')}`);
    else {
      if (!manifest.validation.passed) manifestProblems.push('the manifest records a FAILED validation');
      manifestProblems.push(...verifyManifest({ dir: manualDir, manifest }).slice(0, 5));
      if (!sameRun(manifest.meta, meta)) manifestProblems.push('the manifest belongs to a different run');
    }
  }
  record('MANUAL_MANIFEST', 'Manual artifact manifest and file hashes', manifestProblems);

  // ---- MANUAL_SCHEMAS ----------------------------------------------------------------------------------------------
  const schemaProblems = [];
  for (const file of MANUAL_JSON) {
    const full = path.join(manualDir, file);
    if (!fs.existsSync(full)) { if (MANUAL_REQUIRED.includes(file)) schemaProblems.push(`${file} is missing`); continue; }
    const parsed = loadJson(full, schemaProblems, file);
    if (!parsed) continue;
    const verdict = validate(ARTIFACT_SCHEMAS[file], parsed);
    if (!verdict.valid) schemaProblems.push(`${file}: ${verdict.errors.slice(0, 2).join(', ')}`);
    else if (parsed.meta && !sameRun(parsed.meta, meta)) schemaProblems.push(`${file}: belongs to a different run`);
  }
  record('MANUAL_SCHEMAS', 'Manual artifacts validate against their schemas', schemaProblems);

  // ---- AUTOMATION_ARTIFACTS ----------------------------------------------------------------------------------------
  let automationProblems = [];
  let automation = null;
  try {
    const outcome = validateAutomationStage({ dir: autoDir, manualDir, runContext, repoRoot, secretValues });
    automationProblems = outcome.errors;
    automation = outcome.data && outcome.data.result;
  } catch (error) {
    automationProblems = [`the automation validator could not run: ${error.message}`];
  }
  record('AUTOMATION_ARTIFACTS', 'Automation stage artifacts validate against the checkout', automationProblems);

  // ---- AUTOMATION_PATCH --------------------------------------------------------------------------------------------
  const automationPatchProblems = [];
  const automationPatchFile = path.join(autoDir, 'automation.patch');
  const automationPatchBody = read(automationPatchFile);
  let automationPatchSha = null;
  if (automationPatchBody !== null) {
    automationPatchSha = sha256Text(automationPatchBody);
    if (automationPatchBody.trim().length > 0) automationPatchProblems.push(...verifyPatch({ patchFile: automationPatchFile, allowedPrefixes: writablePaths }).problems.slice(0, 4));
  } else if (automation && ['EXTENDED_EXISTING', 'NEW_AUTOMATION'].includes(automation.decision)) {
    automationPatchProblems.push('the automation decision calls for code changes but no automation.patch exists');
  }
  record('AUTOMATION_PATCH', 'Automation patch passes the patch security gate', automationPatchProblems);

  // ---- EXECUTION_ARTIFACTS -----------------------------------------------------------------------------------------
  const execProblems = [];
  const summary = loadJson(path.join(execDir, 'execution-summary.json'), execProblems, 'execution-summary.json');
  let lastAttempt = null;
  if (summary) {
    const verdict = validate('execution-summary', summary);
    if (!verdict.valid) execProblems.push(`execution-summary.json: ${verdict.errors.slice(0, 2).join(', ')}`);
    else {
      if (!sameRun(summary.meta, meta)) execProblems.push('the execution summary belongs to a different run');
      lastAttempt = summary.attempts[summary.attempts.length - 1] || null;
      if (lastAttempt && lastAttempt.totals.scenarios > 0 && !fs.existsSync(path.join(execDir, `attempt-${lastAttempt.n}`, 'cucumber-report.json'))) {
        execProblems.push(`the execution evidence of attempt ${lastAttempt.n} (cucumber-report.json) is missing`);
      }
    }
  }
  const finalPatchFile = path.join(execDir, 'final.patch');
  const finalPatchBody = read(finalPatchFile) || '';
  const finalPatchSha = finalPatchBody.length > 0 ? sha256Text(finalPatchBody) : EMPTY_SHA;
  let finalFiles = [];
  if (finalPatchBody.trim().length > 0) {
    const gate = verifyPatch({ patchFile: finalPatchFile, allowedPrefixes: writablePaths });
    execProblems.push(...gate.problems.slice(0, 4));
    finalFiles = gate.files;
  }
  const identity = loadJson(path.join(execDir, 'patch-identity.json'), execProblems, 'patch-identity.json');
  let executedSha = null;
  if (identity) {
    executedSha = typeof identity.finalPatchSha256 === 'string' ? identity.finalPatchSha256 : null;
    if (executedSha !== finalPatchSha) execProblems.push('patch-identity.json does not match final.patch (the executed code is not the exported patch)');
    if (identity.meta && !sameRun(identity.meta, meta)) execProblems.push('patch-identity.json belongs to a different run');
  }
  record('EXECUTION_ARTIFACTS', 'Execution artifacts, evidence and patch identity', execProblems);

  // ---- CODE_IDENTITY -----------------------------------------------------------------------------------------------
  const codeProblems = [];
  let head = headSha(repoRoot);
  let treeSha = null;
  if (treeCheck) {
    if (!head) codeProblems.push('the checkout is not a git repository');
    else if (meta && meta.commitSha && !head.startsWith(String(meta.commitSha)) && !String(meta.commitSha).startsWith(head)) codeProblems.push('the checkout is not the commit this run was started on');
    try {
      const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-qa-identity-')), 'tree.patch');
      collectPatch({ repoRoot, allowedPrefixes: writablePaths, outFile: out });
      const body = fs.readFileSync(out, 'utf8');
      treeSha = body.length > 0 ? sha256Text(body) : EMPTY_SHA;
      fs.rmSync(path.dirname(out), { recursive: true, force: true });
      if (treeSha !== finalPatchSha) codeProblems.push('the code in the checkout differs from final.patch (the reviewed code is not the executed code)');
    } catch (error) {
      codeProblems.push(`the checkout could not be compared with final.patch: ${error.message}`);
    }
  }
  record('CODE_IDENTITY', treeCheck ? 'The reviewed code is the executed code (checkout equals final.patch)' : 'Code identity (not checked here)', codeProblems);

  const result = {
    meta,
    stage: stage === 're-review' ? 're-review' : 'review',
    attempt,
    generatedAt: new Date().toISOString(),
    overall: checks.every((c) => c.result === 'PASS') ? 'PASS' : 'FAIL',
    checks,
    identity: {
      commitSha: String(meta && meta.commitSha ? meta.commitSha : ''),
      headSha: head,
      automationPatchSha256: automationPatchSha,
      executedPatchSha256: executedSha,
      finalPatchSha256: finalPatchSha,
      workingTreePatchSha256: treeSha,
      finalPatchBytes: Buffer.byteLength(finalPatchBody),
      finalPatchFiles: finalFiles.slice(0, 60)
    },
    stageFacts: {
      automationGeneration: {
        ...(automation ? { decision: automation.decision } : {}),
        note: 'Statements in generation-stage artifacts describe the state when generation finished (before any execution). The scoped execution below is the authoritative test result.'
      },
      scopedExecution: summary && lastAttempt
        ? { finalStatus: summary.finalStatus, scenarios: lastAttempt.totals.scenarios, passed: lastAttempt.totals.passed, failed: lastAttempt.totals.failed, note: 'Final scoped execution of the code under review.' }
        : { note: 'No scoped execution result is available.' }
    }
  };
  const verdict = validate('integrity-verification', result);
  if (!verdict.valid) throw new Error(`Internal error: integrity result invalid: ${verdict.errors.join('; ')}`);
  return result;
}

function writeIntegrity(file, result) {
  writeJson(file, result);
  return file;
}

/** One human line per integrity result: never contains artifact content, only check ids and counts. */
function integrityEvidence(integrity) {
  const passed = integrity.checks.filter((c) => c.result === 'PASS').length;
  const failed = integrity.checks.filter((c) => c.result === 'FAIL').map((c) => c.id);
  return `Verified deterministically by the trusted pipeline (integrity-verification.json): ${passed}/${integrity.checks.length} checks passed${failed.length ? `; FAILED: ${failed.join(', ')}` : ''}; reviewed patch sha256 ${String(integrity.identity.finalPatchSha256).slice(0, 12)}.`;
}

/**
 * The ARTIFACT_INTEGRITY check of a review is a FACT established by the pipeline, not an opinion: it is set from the trusted
 * result after the reviewer finishes (the reviewer cannot run the validators, so it can only report "unverified").
 * Verdicts, findings and every other check are left untouched.
 */
function bindIntegrityToReview({ reviewFile, integrity }) {
  if (!fs.existsSync(reviewFile)) return false;
  let review;
  try { review = readJson(reviewFile); } catch { return false; }
  if (!review || !Array.isArray(review.checks)) return false;
  const entry = { id: 'ARTIFACT_INTEGRITY', name: 'Artifact integrity', result: integrity.overall, evidence: integrityEvidence(integrity) };
  const index = review.checks.findIndex((c) => c.id === 'ARTIFACT_INTEGRITY');
  if (index >= 0) review.checks[index] = entry; else review.checks.push(entry);
  writeJson(reviewFile, review);
  return true;
}

module.exports = { verifyIntegrity, writeIntegrity, bindIntegrityToReview, integrityEvidence, EMPTY_SHA, sha256Text };
