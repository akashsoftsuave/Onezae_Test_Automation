'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verifyPatch, meaningfulAutomationFiles } = require('./patch-tools');
const { verifyManifest } = require('./manifest');
const { readJson } = require('./util');
const crypto = require('node:crypto');
const { redactText } = require('./sanitize');

/**
 * THE publishing eligibility function. It is the only thing that may allow a branch, commit, push or pull
 * request, and it runs BEFORE any of them. It reads facts (job results/outputs, validated artifacts, the real
 * final patch) - never the agents' prose - and fails closed: anything it cannot establish means COMMENT_ONLY.
 *
 * It is module-agnostic: no module name appears here, so Login, Customers and every other registered module
 * are treated identically.
 *
 * This file must stay dependency-free (the publish job installs no npm packages): no ajv, no yaml.
 *
 * decision   COMMENT_ONLY            post the issue comment; no branch, commit, push or PR
 *            COMMENT_AND_DRAFT_PR    comment + draft PR with the verified automation patch
 * prStatus   NOT_REQUIRED            the run completed and no automation code change is needed
 *            ELIGIBLE                code changes exist and every quality gate passed
 *            BLOCKED                a PR is needed or unknowable, but a gate failed / the pipeline did not complete
 */

const DECISION = Object.freeze({ COMMENT_ONLY: 'COMMENT_ONLY', COMMENT_AND_DRAFT_PR: 'COMMENT_AND_DRAFT_PR' });
const PR_STATUS = Object.freeze({ NOT_REQUIRED: 'NOT_REQUIRED', ELIGIBLE: 'ELIGIBLE', BLOCKED: 'BLOCKED' });
const CODE_CHANGE_DECISIONS = ['EXTENDED_EXISTING', 'NEW_AUTOMATION'];
const AUTOMATION_DECISIONS = ['NO_CHANGES_EXISTING_COVERAGE', 'EXTENDED_EXISTING', 'NEW_AUTOMATION', 'BLOCKED'];

const MESSAGES = Object.freeze({
  ELIGIBLE: 'New or updated automation code exists and every publishing quality gate passed.',
  NO_CHANGES_EXISTING_COVERAGE: 'Existing automation already covers every requested requirement; no code change is needed.',
  EMPTY_PATCH: 'The automation decision claims code changes but the final patch is empty.',
  ONLY_QA_REPORTS: 'The patch contains only QA reports or artifacts, which are never committed.',
  APPLICATION_DEFECT_REPORTED: 'An application defect was reported; it needs an application fix, not automation code.',
  AUTOMATION_GENERATION_FAILED: 'The automation generation stage did not complete.',
  AUTOMATION_VALIDATION_FAILED: 'The automation artifacts failed validation.',
  AUTOMATION_BLOCKED: 'The automation agent reported BLOCKED.',
  CLAUDE_USAGE_LIMIT: 'The Claude usage limit (or a budget/rate limit) was reached.',
  CLAUDE_AUTH_FAILED: 'Claude authentication is missing or was rejected.',
  MANUAL_VALIDATION_FAILED: 'The manual artifacts did not pass validation.',
  EXECUTION_FAILED: 'The required scoped automation execution did not pass.',
  EXECUTION_BLOCKED: 'Scenarios were BLOCKED because an approved synthetic test-data fixture is not provisioned; nothing was verified for them.',
  EXECUTION_NO_SCENARIOS: 'The execution reported PASSED but no scenario ran and passed, so nothing was verified.',
  EXECUTION_NOT_RUN:'The scoped automation execution did not run.',
  REVIEW_REJECTED: 'The independent review did not approve the changes.',
  REVIEW_NOT_EXECUTED: 'The independent review did not run.',
  STOPPED_EARLY: 'The workflow was intentionally stopped before the publishing stages.',
  UNAUTHORIZED: 'Publishing is not authorised for this trigger.',
  ISSUE_NOT_ACCEPTED: 'The issue was not accepted for testing.',
  PATCH_REJECTED: 'The final patch failed the patch security gate.',
  PATCH_INCONSISTENT: 'The patch does not match the automation result.',
  PATCH_IDENTITY_MISMATCH: 'The executed, reviewed and exported patches are not the same code (sha256 mismatch or missing identity record).',
  REVIEW_CORRECTION_EXHAUSTED: 'The review-driven correction loop ended with unresolved review findings.',
  REVIEW_CORRECTION_FAILED: 'The review-driven correction loop did not complete or its summary is missing or invalid.',
  NO_MEANINGFUL_AUTOMATION_CHANGE: 'The patch changes no automation source (feature, page object, step definition or utility code with real content), so there is nothing to review as a pull request.',
  INTEGRITY_FAILED: 'Artifact integrity or run identity could not be verified.',
  ELIGIBILITY_UNDETERMINED: 'Publishing eligibility could not be established, so nothing was published (fail closed).'
});

const { USAGE_LIMIT, AUTH_FAILURE } = require('./claude-failure');

const message = (code) => MESSAGES[code] || code;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** Reads a JSON file: null when absent, `{ __invalid: true }` when unreadable. Never throws. */
function load(...parts) {
  const file = path.join(...parts);
  if (!fs.existsSync(file)) return null;
  try {
    const value = readJson(file);
    return value && typeof value === 'object' ? value : { __invalid: true };
  } catch {
    return { __invalid: true };
  }
}

const usable = (value) => Boolean(value) && !value.__invalid;
const patchPaths = (body) => [...String(body).matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]);

/** Best-effort classification of a Claude stage failure from the stage-run record (and the job output status). */
function claudeFailure(stageDir, jobStatus, extraText = '') {
  const run = load(stageDir, 'stage-run.json');
  const text = [usable(run) ? run.reason : '', usable(run) ? run.status : '', jobStatus || '', extraText].join(' ');
  if (jobStatus === 'PENDING_CONFIGURATION' || (usable(run) && run.status === 'PENDING_CONFIGURATION')) return 'CLAUDE_AUTH_FAILED';
  if (AUTH_FAILURE.test(text)) return 'CLAUDE_AUTH_FAILED';
  if (USAGE_LIMIT.test(text)) return 'CLAUDE_USAGE_LIMIT';
  return null;
}

function evaluate({ needs, outRoot, issueNumber, runId, writablePaths, stopAfter }) {
  const job = (id) => needs[id] || {};
  const result = (id) => job(id).result || 'skipped';
  const out = (id) => job(id).outputs || {};
  const gates = [];
  const reasons = [];
  const addReason = (code, detail) => { if (!reasons.some((r) => r.code === code)) reasons.push({ code, message: detail ? `${message(code)} ${detail}` : message(code) }); };
  const gate = (id, label, result_, code, detail = '') => {
    gates.push({ id, label, result: result_, ...(detail ? { detail: redactText(String(detail)).replace(/\s+/g, ' ').slice(0, 300) } : {}) });
    if (result_ === 'FAIL' && code) addReason(code, detail ? `(${redactText(String(detail)).replace(/\s+/g, ' ').slice(0, 200)})` : '');
  };
  const sameRun = (meta) => Boolean(meta) && Number(meta.issueNumber) === Number(issueNumber) && String(meta.runId) === String(runId);

  // ---- 1. issue accepted + publishing authorised --------------------------------------------------------------
  const issueOut = out('validate-issue');
  const issueOk = issueOut.authorized === 'true' && issueOut.valid === 'true' && (!issueOut.status || issueOut.status === 'ACCEPTED');
  gate('issue', 'Issue accepted and publishing authorised', issueOk ? 'PASS' : 'FAIL', issueOut.authorized === 'true' ? 'ISSUE_NOT_ACCEPTED' : 'UNAUTHORIZED', issueOk ? '' : `verdict ${issueOut.status || 'unknown'}`);

  // ---- 2. the workflow ran to the end ------------------------------------------------------------------------
  const stopped = stopAfter && stopAfter !== 'full';
  gate('scope', 'Workflow ran to completion (not stopped early)', stopped ? 'FAIL' : 'PASS', 'STOPPED_EARLY', stopped ? `stop_after=${String(stopAfter).slice(0, 20)}` : '');

  // ---- 3. manual artifacts validated, intact, same run ---------------------------------------------------------
  const manualDir = path.join(outRoot, 'manual');
  const manifest = load(manualDir, 'artifact-manifest.json');
  let manualOk = result('validate-manual-artifacts') === 'success' && out('validate-manual-artifacts').valid === 'true' && usable(manifest) && manifest.validation && manifest.validation.passed === true;
  let integrityProblem = '';
  if (manualOk) {
    const problems = verifyManifest({ dir: manualDir, manifest });
    if (problems.length > 0) integrityProblem = `manual artifacts: ${problems.slice(0, 3).join('; ')}`;
    else if (!sameRun(manifest.meta)) integrityProblem = 'manual artifacts belong to a different run';
  }
  if (!manualOk) {
    const preflight = load(outRoot, 'preflight', 'claude.json');
    const blockers = usable(preflight) && Array.isArray(preflight.blockers) ? preflight.blockers.join(' ') : '';
    const code = claudeFailure(manualDir, out('manual-testing-agent').status || out('claude-connectivity').status, blockers) || 'MANUAL_VALIDATION_FAILED';
    gate('manual', 'Manual artifacts validated', 'FAIL', code, `manual agent ${out('manual-testing-agent').status || result('manual-testing-agent')}, validation ${result('validate-manual-artifacts')}`);
  } else {
    gate('manual', 'Manual artifacts validated', 'PASS');
  }

  // ---- 4. automation generated + validated ----------------------------------------------------------------------
  const autoDir = path.join(outRoot, 'automation');
  const auto = load(autoDir, 'automation-result.json');
  const autoShape = usable(auto) && AUTOMATION_DECISIONS.includes(auto.decision) && Array.isArray(auto.filesChanged);
  const generated = result('automation-generation-agent') === 'success' && out('automation-generation-agent').valid === 'true' && autoShape;
  if (!generated) {
    const stageRun = load(autoDir, 'stage-run.json');
    const claude = claudeFailure(autoDir, '');
    const ran = result('automation-generation-agent') !== 'skipped';
    const code = claude || (ran && usable(stageRun) && stageRun.status === 'OK' ? 'AUTOMATION_VALIDATION_FAILED' : 'AUTOMATION_GENERATION_FAILED');
    gate('automation', 'Automation generated and validated', 'FAIL', code, `job ${result('automation-generation-agent')}`);
  } else if (auto.decision === 'BLOCKED') {
    gate('automation', 'Automation generated and validated', 'FAIL', 'AUTOMATION_BLOCKED', 'decision BLOCKED');
  } else {
    gate('automation', 'Automation generated and validated', 'PASS', null, `decision ${auto.decision}`);
  }
  if (generated && !sameRun(auto.meta)) integrityProblem = integrityProblem || 'automation result belongs to a different run';

  // ---- 5. the actual final patch ------------------------------------------------------------------------------------
  const patchFile = path.join(outRoot, 'execution', 'final.patch');
  const patchBody = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
  const patchEmpty = patchBody.trim().length === 0;
  const files = patchEmpty ? [] : patchPaths(patchBody);
  const codeDecision = generated && CODE_CHANGE_DECISIONS.includes(auto.decision);
  const noChangesDecision = generated && auto.decision === 'NO_CHANGES_EXISTING_COVERAGE';
  const execSummary = load(outRoot, 'execution', 'execution-summary.json');
  const execShape = usable(execSummary) && typeof execSummary.finalStatus === 'string';
  const corrections = execShape && execSummary.corrections && Number(execSummary.corrections.used) > 0;
  let patchOk = false;
  let patchDetail = '';
  if (patchEmpty) {
    patchDetail = 'final patch is empty';
  } else {
    const verdict = verifyPatch({ patchFile, allowedPrefixes: writablePaths });
    const onlyReports = files.length > 0 && files.every((f) => /^(docs\/|ai-qa-out\/|reports\/|ai-qa\/)/.test(f));
    if (verdict.problems.length > 0) {
      patchDetail = verdict.problems.slice(0, 3).join('; ');
      if (onlyReports) addReason('ONLY_QA_REPORTS');
    } else {
      patchOk = true;
      const declared = generated ? auto.filesChanged.map((f) => f && f.path) : [];
      const missingFromPatch = declared.filter((p) => !files.includes(p));
      const undeclared = files.filter((p) => !declared.includes(p));
      if (missingFromPatch.length > 0) { patchOk = false; patchDetail = `declared but absent from the patch: ${missingFromPatch.slice(0, 3).join(', ')}`; }
      else if (undeclared.length > 0 && !corrections) { patchOk = false; patchDetail = `in the patch but not declared by the automation agent: ${undeclared.slice(0, 3).join(', ')}`; }
      else if (meaningfulAutomationFiles(patchBody).length === 0) { patchOk = false; patchDetail = `no automation source with real content (files: ${files.slice(0, 3).join(', ')})`; }
    }
  }

  // ---- 6. scoped execution ---------------------------------------------------------------------------------------------
  const execRan = result('automation-execution') === 'success' && execShape;
  // A PASSED status alone is not evidence: the last attempt must show scenarios that actually ran and passed. (Regression: issue #5
  // run 46633935308 reported PASSED with 0 scenarios; the execution stage no longer produces that, and the publisher refuses it too.)
  const lastAttempt = execShape && Array.isArray(execSummary.attempts) ? execSummary.attempts[execSummary.attempts.length - 1] : null;
  const scenariosRan = Boolean(lastAttempt && lastAttempt.totals && Number(lastAttempt.totals.scenarios) > 0 && Number(lastAttempt.totals.passed) > 0);
  const execPassed = execRan && execSummary.finalStatus === 'PASSED' && scenariosRan && out('automation-execution').status !== 'FAILED';
  if (execPassed) gate('execution', 'Scoped automation execution passed', 'PASS');
  else if (!execRan) gate('execution', 'Scoped automation execution passed', 'FAIL', 'EXECUTION_NOT_RUN', `job ${result('automation-execution')}`);
  else if (execSummary.finalStatus === 'PASSED' && !scenariosRan) gate('execution', 'Scoped automation execution passed', 'FAIL', 'EXECUTION_NO_SCENARIOS', 'final status PASSED but no scenario ran and passed');
  else gate('execution', 'Scoped automation execution passed', 'FAIL', execSummary.finalStatus === 'BLOCKED' ? 'EXECUTION_BLOCKED' : 'EXECUTION_FAILED', `final status ${execSummary.finalStatus}`);
  if (execShape && !sameRun(execSummary.meta)) integrityProblem = integrityProblem || 'execution summary belongs to a different run';
  const defectFailures = execShape && Array.isArray(execSummary.attempts)
    ? execSummary.attempts.flatMap((a) => (Array.isArray(a.failures) ? a.failures : [])).filter((f) => f && f.classification === 'APPLICATION_DEFECT').length
    : 0;

  // ---- 6b. review-driven correction loop (only when the first review asked for changes) -----------------------------------
  const finalPatchSha = patchEmpty ? sha256('') : sha256(patchBody);
  const trusted = load(outRoot, 'review', 'integrity-verification.json');
  const identityRecord = load(outRoot, 'execution', 'patch-identity.json');
  const loopRan = result('review-correction') !== 'skipped';
  const loopSummary = load(outRoot, 'review-loop', 'review-loop-summary.json');
  const loopShape = usable(loopSummary) && typeof loopSummary.finalOutcome === 'string' && Array.isArray(loopSummary.attempts);
  if (!loopRan) {
    gate('correction', 'Review-driven correction loop', 'NOT_APPLICABLE', null, 'the first review did not need a correction');
  } else if (result('review-correction') !== 'success' || !loopShape) {
    gate('correction', 'Review-driven correction loop', 'FAIL', 'REVIEW_CORRECTION_FAILED', `job ${result('review-correction')}`);
  } else if (loopSummary.finalOutcome !== 'APPROVED' || loopSummary.finalVerdict !== 'APPROVED') {
    gate('correction', 'Review-driven correction loop', 'FAIL', 'REVIEW_CORRECTION_EXHAUSTED', `outcome ${String(loopSummary.finalOutcome).slice(0, 30)} after ${Number(loopSummary.attemptsUsed) || 0} of ${Number(loopSummary.maxAttempts) || 0} attempt(s); ${Array.isArray(loopSummary.unresolvedFindings) ? loopSummary.unresolvedFindings.length : 0} unresolved finding(s)`);
  } else if (loopSummary.finalPatchSha256 !== finalPatchSha || loopSummary.executedPatchSha256 !== finalPatchSha || loopSummary.reviewedPatchSha256 !== finalPatchSha) {
    gate('correction', 'Review-driven correction loop', 'FAIL', 'PATCH_IDENTITY_MISMATCH', 'the loop summary does not refer to the final patch');
  } else {
    gate('correction', 'Review-driven correction loop', 'PASS', null, `approved after ${loopSummary.attemptsUsed} correction attempt(s)`);
  }
  if (loopRan && loopShape && !sameRun(loopSummary.meta)) integrityProblem = integrityProblem || 'review-loop summary belongs to a different run';

  // ---- 7. independent review ----------------------------------------------------------------------------------------------
  const review = load(outRoot, 'review', 'review-result.json');
  const reviewRan = result('review-agent') === 'success' && usable(review) && typeof review.status === 'string';
  if (reviewRan && review.status === 'APPROVED') gate('review', 'Independent review approved', 'PASS');
  else if (!reviewRan) {
    const claude = claudeFailure(path.join(outRoot, 'review'), '');
    gate('review', 'Independent review approved', 'FAIL', claude || 'REVIEW_NOT_EXECUTED', `job ${result('review-agent')}`);
  } else gate('review', 'Independent review approved', 'FAIL', 'REVIEW_REJECTED', `status ${String(review.status).slice(0, 30)}`);
  if (reviewRan && !sameRun(review.meta)) integrityProblem = integrityProblem || 'review result belongs to a different run';

  // ---- 8. patch gate (paths, content, secrets) + integrity -----------------------------------------------------------
  // An empty patch is the EXPECTED outcome when existing coverage is sufficient, so it is not a failure there.
  if (patchEmpty && noChangesDecision) gate('patch', 'Automation code change (patch security gate)', 'NOT_APPLICABLE', null, 'no code change is needed');
  else if (patchEmpty) gate('patch', 'Automation code change (patch security gate)', 'FAIL', null, patchDetail);
  else gate('patch', 'Automation code change (patch security gate)', patchOk ? 'PASS' : 'FAIL', /declared|not declared/.test(patchDetail) ? 'PATCH_INCONSISTENT' : /^no automation source/.test(patchDetail) ? 'NO_MEANINGFUL_AUTOMATION_CHANGE' : 'PATCH_REJECTED', patchDetail);
  // The deterministic integrity verification of the trusted pipeline (never an agent) must exist, belong to this run and PASS for a review that ran.
  if (reviewRan) {
    if (!usable(trusted)) integrityProblem = integrityProblem || 'the trusted integrity verification is missing';
    else if (!sameRun(trusted.meta)) integrityProblem = integrityProblem || 'the trusted integrity verification belongs to a different run';
    else if (trusted.overall !== 'PASS') integrityProblem = integrityProblem || `the trusted integrity verification FAILED (${(trusted.checks || []).filter((c) => c.result === 'FAIL').map((c) => c.id).slice(0, 4).join(', ')})`;
  } else if (usable(trusted) && trusted.overall === 'FAIL') {
    integrityProblem = integrityProblem || 'the trusted integrity verification FAILED, so the review was blocked';
  }
  gate('integrity', 'Artifact integrity and run identity verified', integrityProblem ? 'FAIL' : manualOk ? 'PASS' : 'NOT_RUN', 'INTEGRITY_FAILED', integrityProblem);

  // The executed code, the reviewed code and the code about to be published must be ONE patch.
  let identityDetail = '';
  const reviewedSha = usable(trusted) && trusted.identity ? trusted.identity.finalPatchSha256 : null;
  const executedSha = usable(identityRecord) ? identityRecord.finalPatchSha256 : null;
  if (!executedSha) identityDetail = 'no patch identity record for the executed code';
  else if (executedSha !== finalPatchSha) identityDetail = 'the executed patch differs from the final patch';
  else if (!reviewedSha) identityDetail = 'no reviewed-patch identity (trusted integrity verification)';
  else if (reviewedSha !== finalPatchSha) identityDetail = 'the reviewed patch differs from the final patch';
  if (patchEmpty && noChangesDecision) gate('identity', 'Executed, reviewed and published patch are identical', 'NOT_APPLICABLE', null, 'no code change is needed');
  else if (!generated) gate('identity', 'Executed, reviewed and published patch are identical', 'NOT_RUN');
  else gate('identity', 'Executed, reviewed and published patch are identical', identityDetail ? 'FAIL' : 'PASS', 'PATCH_IDENTITY_MISMATCH', identityDetail);

  // ---- decision -----------------------------------------------------------------------------------------------------------
  const passed = (ids) => ids.every((id) => gates.find((g) => g.id === id).result === 'PASS');
  const coverageGates = ['issue', 'scope', 'manual', 'automation', 'execution', 'review', 'integrity'];
  const allPass = passed([...coverageGates, 'patch', 'identity']) && ['PASS', 'NOT_APPLICABLE'].includes(gates.find((g) => g.id === 'correction').result);
  let prStatus;
  let primary;
  if (generated && auto.decision === 'BLOCKED') {
    prStatus = PR_STATUS.BLOCKED;
  } else if (noChangesDecision) {
    // Scenario A. A non-empty patch contradicting "no changes" is a defect in the run: fail closed, no PR.
    if (!patchEmpty) { prStatus = PR_STATUS.BLOCKED; addReason('PATCH_INCONSISTENT', '(decision NO_CHANGES_EXISTING_COVERAGE but the final patch is not empty)'); } else prStatus = PR_STATUS.NOT_REQUIRED;
    if (patchEmpty && passed(coverageGates)) primary = 'NO_CHANGES_EXISTING_COVERAGE';
  } else if (codeDecision || !patchEmpty) {
    prStatus = allPass && codeDecision ? PR_STATUS.ELIGIBLE : PR_STATUS.BLOCKED;
    // Reported whatever else failed: declared automation files that are not in the patch is the most important single fact
    // (run 46633935308 declared four created files and exported nothing).
    if (codeDecision && patchEmpty) addReason('EMPTY_PATCH', `(declared: ${auto.filesChanged.map((f) => f && f.path).filter(Boolean).slice(0, 4).join(', ') || 'none'})`);
    if (!codeDecision && !patchEmpty) addReason('PATCH_INCONSISTENT', '(a patch exists but the automation decision does not call for code changes)');
    if (prStatus === PR_STATUS.ELIGIBLE) primary = 'ELIGIBLE';
  } else {
    prStatus = PR_STATUS.BLOCKED; // the pipeline never produced an automation decision
  }
  if (defectFailures > 0 || (manifest && usable(manifest) && fs.existsSync(path.join(manualDir, 'defects.json')) && (load(manualDir, 'defects.json') || {}).defects?.length > 0)) {
    if (prStatus !== PR_STATUS.ELIGIBLE) addReason('APPLICATION_DEFECT_REPORTED');
  }
  if (noChangesDecision) addReason('NO_CHANGES_EXISTING_COVERAGE');
  if (primary === 'ELIGIBLE') addReason('ELIGIBLE');
  const ordered = primary ? [reasons.find((r) => r.code === primary), ...reasons.filter((r) => r.code !== primary)] : reasons;
  if (ordered.length === 0) addReason('ELIGIBILITY_UNDETERMINED');
  const finalReasons = ordered.length ? ordered : reasons;

  const createPr = prStatus === PR_STATUS.ELIGIBLE;
  return {
    schemaVersion: '1.0.0',
    decision: createPr ? DECISION.COMMENT_AND_DRAFT_PR : DECISION.COMMENT_ONLY,
    prStatus,
    createPr,
    primaryReason: finalReasons[0],
    reasons: finalReasons.slice(0, 12),
    gates,
    patch: !patchEmpty ? { files: files.slice(0, 50), bytes: Buffer.byteLength(patchBody), sha256: finalPatchSha } : null
  };
}

/** Never throws; any failure to establish eligibility is COMMENT_ONLY. */
function decidePublishing({ needs = {}, outRoot, issueNumber, runId, writablePaths = [], stopAfter = '' }) {
  try {
    if (!outRoot || !Array.isArray(writablePaths) || writablePaths.length === 0) throw new Error('missing inputs');
    return evaluate({ needs: needs && typeof needs === 'object' ? needs : {}, outRoot, issueNumber, runId, writablePaths, stopAfter });
  } catch (error) {
    const reason = { code: 'ELIGIBILITY_UNDETERMINED', message: `${message('ELIGIBILITY_UNDETERMINED')} (${redactText(String(error && error.message)).slice(0, 120)})` };
    return { schemaVersion: '1.0.0', decision: DECISION.COMMENT_ONLY, prStatus: PR_STATUS.BLOCKED, createPr: false, primaryReason: reason, reasons: [reason], gates: [], patch: null };
  }
}

/** Re-validates a decision read back from a file (the comment renderer does this). Unknown shapes are rejected. */
function sanitizeDecision(raw) {
  if (!raw || typeof raw !== 'object' || !Object.values(DECISION).includes(raw.decision) || !Object.values(PR_STATUS).includes(raw.prStatus)) return null;
  const clean = (v, n = 300) => redactText(String(v ?? '')).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/::/g, ': :').replace(/\s+/g, ' ').trim().slice(0, n);
  const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  const reasons = list(raw.reasons, 12).map((r) => ({ code: clean(r && r.code, 60), message: clean(r && r.message) }));
  return {
    decision: raw.decision,
    prStatus: raw.prStatus,
    createPr: raw.decision === DECISION.COMMENT_AND_DRAFT_PR && raw.prStatus === PR_STATUS.ELIGIBLE,
    primaryReason: reasons[0] || { code: 'ELIGIBILITY_UNDETERMINED', message: message('ELIGIBILITY_UNDETERMINED') },
    reasons,
    gates: list(raw.gates, 20).map((g) => ({ id: clean(g && g.id, 40), label: clean(g && g.label, 120), result: ['PASS', 'FAIL', 'NOT_RUN', 'NOT_APPLICABLE'].includes(g && g.result) ? g.result : 'FAIL', detail: clean(g && g.detail, 300) })),
    patch: raw.patch && typeof raw.patch === 'object' ? { files: list(raw.patch.files, 50).map((f) => clean(f, 160)), bytes: Number(raw.patch.bytes) || 0, ...(/^[0-9a-f]{64}$/.test(String(raw.patch.sha256 || '')) ? { sha256: raw.patch.sha256 } : {}) } : null
  };
}

module.exports = { decidePublishing, sanitizeDecision, DECISION, PR_STATUS, MESSAGES, CODE_CHANGE_DECISIONS };
