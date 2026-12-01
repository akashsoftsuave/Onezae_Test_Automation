'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { runClaude } = require('./claude-runner');
const { handoffOutputSchema, validate } = require('./schemas');
const { classifyReview, summarizeFindings, unresolvedFindings } = require('./review-findings');
const { snapshotAutomation, hashProtected, verifyCorrection, restoreAutomation, listOutsideChanges } = require('./correction-gate');
const { verifyIntegrity } = require('./integrity');
const { protectEvidence } = require('./evidence-guard');
const { executeReviewStage } = require('./review-stage');
const { validateReviewStage } = require('./stage-validate');
const { classifyClaudeFailure } = require('./claude-failure');
const { collectPatch, verifyPatch } = require('./patch-tools');
const { readJson, writeJson, ensureDir, REPO_ROOT } = require('./util');

/**
 * Review-driven correction loop (trusted orchestrator).
 *
 * When the independent review says CHANGES_REQUIRED, the findings that an automation correction can legitimately fix are handed
 * to the automation correction agent (the existing `correction` stage: same agent, tools, turn/budget/timeout limits). After EVERY
 * correction the pipeline, not a model, proves the change was only an improvement and then re-proves everything else:
 *
 *   correction session -> scope + protected-evidence + no-weakening gate -> patch security gate -> scoped re-execution
 *   -> deterministic integrity verification -> independent re-review (read-only, no shell) -> validated verdict
 *
 * Bounded: at most `maxReviewCorrectionAttempts` attempts and a hard cost ceiling over all sessions of all attempts;
 * authentication/quota failures and security findings are never retried. A rejected correction is rolled back so nothing it
 * touched survives. Every attempt is recorded (review-loop/attempt-N/) and nothing earlier is overwritten: the original review,
 * execution evidence and patch are preserved in attempt-0.
 */

const PROTECTED_DIRS = ['issue', 'manual', 'automation', 'review', 'integrity', 'execution'];
const WRITABLE = ['features/', 'pages/', 'step_definitions/', 'utils/'];

const sha256Text = (text) => crypto.createHash('sha256').update(text).digest('hex');
const EMPTY = sha256Text('');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const rel = (root, file) => path.relative(root, file).split(path.sep).join('/');

function copyDir(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

function replaceDir(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  copyDir(from, to);
}

const patchSha = (file) => (fs.existsSync(file) ? (fs.readFileSync(file, 'utf8').length > 0 ? sha256Text(fs.readFileSync(file, 'utf8')) : EMPTY) : null);

/** The sanitised input of one correction attempt: what to fix and what must not change. Written by the pipeline. */
function buildCorrectionRequest({ attempt, maxAttempts, classified, outRoot, executionFailures = [] }) {
  return {
    attempt,
    maxAttempts,
    instruction: 'Fix ONLY the eligible findings below in the automation source (features/, pages/, step_definitions/, utils/). Never remove or weaken an assertion, skip a scenario, change an expected result, edit manual evidence, requirements, acceptance criteria, review results or any file outside the automation source. If a finding cannot be fixed by a code change, change nothing for it and say so.',
    eligibleFindings: classified.fixable.map((f) => ({ id: f.id, severity: f.severity, file: f.file, ...(f.line ? { line: f.line } : {}), issue: f.issue, impact: f.impact, fix: f.fix })),
    notForCorrection: classified.findings.filter((f) => f.disposition !== 'FIXABLE').map((f) => ({ id: f.id, severity: f.severity, kind: f.kind, file: f.file, disposition: f.disposition, issue: f.issue.slice(0, 300) })),
    executionFailuresToFix: executionFailures.map((f) => ({ scenario: f.scenario, tags: f.tags, step: f.step, message: f.message, classification: f.classification })),
    evidence: {
      requirements: `${rel(path.dirname(outRoot), path.join(outRoot, 'manual', 'requirements.json'))}`,
      manualTestCases: `${rel(path.dirname(outRoot), path.join(outRoot, 'manual', 'manual-test-cases.json'))}`,
      manualExecutionResults: `${rel(path.dirname(outRoot), path.join(outRoot, 'manual', 'manual-execution-results.json'))}`,
      automationResult: `${rel(path.dirname(outRoot), path.join(outRoot, 'automation', 'automation-result.json'))}`,
      executionSummary: `${rel(path.dirname(outRoot), path.join(outRoot, 'execution', 'execution-summary.json'))}`,
      currentPatch: `${rel(path.dirname(outRoot), path.join(outRoot, 'execution', 'final.patch'))}`
    }
  };
}

/**
 * @param {object} p
 * @param {string} p.outRoot        ai-qa-out
 * @param {object} p.runContext     validated run context (meta, writablePaths, ...)
 * @param {object} p.limits         ai-qa/config/limits.json
 * @param {Function} p.executeScoped async ({ outDir, attempt }) => { summary, patch }   (production: runScopedExecution)
 * @param {Function} [p.claude]     runClaude-compatible; used for the correction and the re-review sessions
 */
async function runReviewLoop({ outRoot, repoRoot = REPO_ROOT, runContext, limits, executeScoped, claude = runClaude, secretValues = [], correctionPromptFile, reviewPromptFile }) {
  const writable = runContext.writablePaths || WRITABLE;
  const maxAttempts = Number.isInteger(limits.maxReviewCorrectionAttempts) ? limits.maxReviewCorrectionAttempts : 2;
  const budgetUsd = num(limits.maxReviewLoopBudgetUsd) || 11;
  const stageCost = (name) => num(limits.stages && limits.stages[name] && limits.stages[name].maxBudgetUsd);
  const loopDir = path.join(outRoot, 'review-loop');
  const reviewDir = path.join(outRoot, 'review');
  const execDir = path.join(outRoot, 'execution');
  const manualDir = path.join(outRoot, 'manual');
  ensureDir(loopDir);

  const record = { attempts: [], spent: 0 };
  const reviewFile = path.join(reviewDir, 'review-result.json');
  const loadReview = () => readJson(reviewFile);

  // ---- attempt 0: preserve what the run produced before the loop touches anything ---------------------------------------
  const zero = path.join(loopDir, 'attempt-0');
  copyDir(execDir, path.join(zero, 'execution'));
  copyDir(reviewDir, path.join(zero, 'review'));
  let review = loadReview();
  let reviewIntegrity = fs.existsSync(path.join(reviewDir, 'integrity-verification.json')) ? readJson(path.join(reviewDir, 'integrity-verification.json')) : null;
  const initial = classifyReview(review, { writablePaths: writable, round: 0 });
  const initialReview = { verdict: review.status, findings: summarizeFindings(initial.findings) };
  let findings = initial;

  let finalOutcome = null;
  let stopReason = '';
  let pendingFailures = [];

  const finish = (outcome, reason) => { finalOutcome = outcome; stopReason = reason; };

  // No Claude session below may read RAW output of an execution (reports, screenshots, videos): sanitise the evidence and remove the
  // scratch directories before every session that follows an execution. (The sanitiser used to run only at the end of the job.)
  const guard = () => protectEvidence({ repoRoot, dirs: [execDir, loopDir], secretValues });
  guard();

  // The loop only ever starts from a verified state: the code in the checkout must be the executed, reviewed code.
  const startIntegrity = verifyIntegrity({ outRoot, repoRoot, runContext, stage: 're-review', attempt: 0, secretValues, writablePaths: writable });
  writeJson(path.join(zero, 'integrity-verification.json'), startIntegrity);
  if (startIntegrity.overall !== 'PASS') {
    finish('INTEGRITY_FAILED', `The state entering the correction loop failed deterministic integrity verification (${startIntegrity.checks.filter((c) => c.result === 'FAIL').map((c) => c.id).join(', ')}).`);
  }

  for (let n = 1; !finalOutcome && n <= maxAttempts; n += 1) {
    const classified = findings;
    if (!classified.correctable) {
      if (classified.reason === 'REVIEW_APPROVED') finish('APPROVED', 'The independent review approved the code; no correction was needed.');
      else if (classified.reason === 'SECURITY_FINDING') finish('STOPPED', 'The review reported a security violation. Security findings are never auto-corrected or retried.');
      else if (classified.reason === 'REVIEW_BLOCKED') finish('STOPPED', 'The independent review was BLOCKED; there is nothing a code correction can fix.');
      else finish('UNRESOLVED', 'No finding is fixable by a change to the automation source (application defects, report-only or process findings stay open).');
      break;
    }
    const attemptDir = path.join(loopDir, `attempt-${n}`);
    ensureDir(attemptDir);
    const attempt = { attempt: n, outcome: 'CORRECTION_FAILED', originalFindings: summarizeFindings(classified.findings), eligibleFindingIds: classified.fixable.map((f) => f.id), correctedFiles: [], remainingFindings: [], reviewVerdict: review.status, integrity: 'NOT_RUN', costUsd: 0, notes: [] };
    record.attempts.push(attempt);

    // ---- hard cost ceiling over all sessions of all attempts ---------------------------------------------------------
    if (record.spent + stageCost('correction') + stageCost('review') > budgetUsd) {
      attempt.outcome = 'COST_BUDGET_EXHAUSTED';
      attempt.notes.push(`The total cost ceiling (${budgetUsd} USD) would be exceeded by another correction and review session (spent ${record.spent.toFixed(2)} USD).`);
      finish('UNRESOLVED', `The review-loop cost ceiling (${budgetUsd} USD) was reached before the findings were resolved.`);
      break;
    }

    // ---- correction session (existing `correction` stage: same agent, tools and limits) ---------------------------------
    const request = buildCorrectionRequest({ attempt: n, maxAttempts, classified, outRoot, executionFailures: pendingFailures });
    const findingsFile = path.join(attemptDir, 'review-findings.json');
    writeJson(findingsFile, request);
    guard();
    const before = snapshotAutomation(repoRoot, writable);
    const protectedBefore = hashProtected(outRoot, PROTECTED_DIRS);
    const backup = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ai-qa-protected-'));
    for (const dir of PROTECTED_DIRS) copyDir(path.join(outRoot, dir), path.join(backup, dir));
    const cleanBackup = () => fs.rmSync(backup, { recursive: true, force: true });
    const prompt = fs.readFileSync(correctionPromptFile, 'utf8')
      .replace('{{FINDINGS_FILE}}', rel(repoRoot, findingsFile)).replace('{{ATTEMPT}}', String(n)).replace('{{MAX_ATTEMPTS}}', String(maxAttempts));
    const correction = await claude({ stage: 'correction', prompt, outDir: path.join(attemptDir, 'correction'), schema: handoffOutputSchema(), browserMode: 'none', secretValues });
    attempt.costUsd += num(correction.costUsd);
    record.spent += num(correction.costUsd);

    const rollback = () => restoreAutomation({ repoRoot, snapshot: before, prefixes: writable });

    if (correction.status !== 'OK') {
      cleanBackup();
      rollback();
      const kind = classifyClaudeFailure(correction);
      attempt.outcome = kind ? 'NOT_RETRYABLE' : 'CORRECTION_FAILED';
      attempt.notes.push(`The correction session did not complete (${String(correction.status).slice(0, 40)}${kind ? `; ${kind}` : ''}); the working tree was restored.`);
      if (kind) { finish('STOPPED', `The correction session failed with ${kind}; authentication and quota failures are never retried.`); break; }
      continue;
    }

    // ---- deterministic correction gate -------------------------------------------------------------------------------------
    const after = snapshotAutomation(repoRoot, writable);
    const verdict = verifyCorrection({ before, after, protectedBefore, protectedAfter: hashProtected(outRoot, PROTECTED_DIRS) });
    const outside = listOutsideChanges({ repoRoot, prefixes: writable });
    if (verdict.drift.length > 0 || outside.length > 0) {
      // A prohibited action (protected evidence or a framework/workflow/configuration file): undone, recorded, never retried.
      for (const dir of PROTECTED_DIRS) replaceDir(path.join(backup, dir), path.join(outRoot, dir));
      cleanBackup();
      rollback();
      attempt.outcome = 'CORRECTION_REJECTED';
      attempt.notes.push(...verdict.drift.slice(0, 4).map((p) => `Rejected: protected evidence was modified (${p})`), ...outside.slice(0, 4).map((o) => `Rejected: ${o.file} is outside the writable automation areas`), 'Everything the correction touched was restored.');
      finish('STOPPED', 'The correction attempted a prohibited action (protected evidence or a protected framework file); it is undone and never retried.');
      break;
    }
    cleanBackup();
    const problems = verdict.problems;
    attempt.notes.push(...verdict.notes);
    if (problems.length > 0) {
      rollback();
      attempt.outcome = 'CORRECTION_REJECTED';
      attempt.notes.push(...problems.slice(0, 8).map((p) => `Rejected: ${p}`), 'The working tree was restored; nothing from this correction survives.');
      continue;
    }
    if (verdict.empty) {
      attempt.outcome = 'NO_CHANGE';
      attempt.notes.push('The correction session changed no file; there is nothing to re-execute or re-review.');
      continue;
    }
    attempt.correctedFiles = [...verdict.changed, ...verdict.added].sort();
    writeJson(path.join(attemptDir, 'correction-files.json'), { files: attempt.correctedFiles.map((f) => ({ path: f, beforeSha256: before.has(f) ? sha256Text(before.get(f)) : null, afterSha256: sha256Text(after.get(f)) })) });
    attempt.correctionFingerprintSha256 = sha256Text(attempt.correctedFiles.map((f) => `${f}:${sha256Text(after.get(f))}`).join('\n'));

    // ---- patch security gate BEFORE anything runs with QA credentials ---------------------------------------------------
    const candidate = path.join(attemptDir, 'candidate.patch');
    try {
      collectPatch({ repoRoot, allowedPrefixes: writable, outFile: candidate });
      const gate = verifyPatch({ patchFile: candidate, allowedPrefixes: writable });
      if (gate.problems.length > 0) throw new Error(gate.problems.slice(0, 4).join('; '));
    } catch (error) {
      rollback();
      attempt.outcome = 'CORRECTION_REJECTED';
      attempt.notes.push(`Rejected by the patch security gate: ${String(error.message).slice(0, 300)}`, 'The working tree was restored.');
      finish('STOPPED', 'The correction violated the patch security gate (credential, environment, network or protected-path access); it is undone and never retried.');
      break;
    } finally {
      fs.rmSync(candidate, { force: true });
    }

    // ---- scoped re-execution of the corrected code -----------------------------------------------------------------------
    const exec = await executeScoped({ outDir: path.join(attemptDir, 'execution'), attempt: n });
    const last = exec.summary.attempts[exec.summary.attempts.length - 1];
    attempt.patchSha256 = exec.patch.sha256 || null;
    attempt.execution = { finalStatus: exec.summary.finalStatus, scenarios: last ? last.totals.scenarios : 0, passed: last ? last.totals.passed : 0, failed: last ? last.totals.failed + last.totals.undefined : 0 };
    guard(); // the corrected code was just executed with the QA credentials: its raw output must not reach the next sessions
    const proven = exec.summary.finalStatus === 'PASSED' && last && last.totals.scenarios > 0 && last.totals.passed > 0 && exec.patch.exported;
    if (!proven) {
      attempt.outcome = 'EXECUTION_FAILED';
      attempt.notes.push(`The corrected code did not pass its scoped re-execution (${exec.summary.finalStatus}${exec.patch.error ? `; patch export: ${String(exec.patch.error).slice(0, 120)}` : ''}).`);
      pendingFailures = (last ? last.failures : []).filter((f) => f.classification === 'AUTOMATION_CODE_DEFECT');
      if (pendingFailures.length === 0) { finish('UNRESOLVED', 'The re-execution failed for a reason a code correction cannot fix (application, environment or data).'); break; }
      continue;
    }
    pendingFailures = [];

    // The new execution becomes THE execution evidence of the run; the original stays in attempt-0.
    replaceDir(path.join(attemptDir, 'execution'), execDir);
    {
      // Record the review-driven corrections in the promoted summary (they explain why files may differ from the generation-time
      // declaration) and point at the preserved original execution.
      const originalSummary = readJson(path.join(zero, 'execution', 'execution-summary.json'));
      const promoted = readJson(path.join(execDir, 'execution-summary.json'));
      promoted.corrections = { used: (originalSummary.corrections ? originalSummary.corrections.used : 0) + n, max: (originalSummary.corrections ? originalSummary.corrections.max : 0) + maxAttempts };
      promoted.notes = [...(promoted.notes || []), `Re-executed after review-driven correction attempt ${n}; the original execution evidence is preserved in review-loop/attempt-0.`].slice(0, 20);
      writeJson(path.join(execDir, 'execution-summary.json'), promoted);
    }

    // ---- deterministic integrity verification, then the independent re-review --------------------------------------------
    const integrity = verifyIntegrity({ outRoot, repoRoot, runContext, stage: 're-review', attempt: n, secretValues, writablePaths: writable });
    attempt.integrity = integrity.overall;
    if (record.spent + stageCost('review') > budgetUsd) {
      attempt.outcome = 'COST_BUDGET_EXHAUSTED';
      attempt.notes.push('The cost ceiling does not allow another independent review.');
      finish('UNRESOLVED', `The review-loop cost ceiling (${budgetUsd} USD) was reached before the corrected code could be re-reviewed.`);
      break;
    }
    copyDir(reviewDir, path.join(attemptDir, 'previous-review'));
    fs.rmSync(reviewDir, { recursive: true, force: true });
    const stage = await executeReviewStage({ runContext, outRoot, secretValues, integrity, runner: claude, promptFile: reviewPromptFile });
    attempt.costUsd += num(stage.result.costUsd);
    record.spent += num(stage.result.costUsd);
    reviewIntegrity = integrity;
    if (integrity.overall !== 'PASS') {
      attempt.outcome = 'INTEGRITY_FAILED';
      attempt.notes.push(`Integrity verification failed (${integrity.checks.filter((c) => c.result === 'FAIL').map((c) => c.id).join(', ')}); the re-review was not started.`);
      finish('INTEGRITY_FAILED', 'Deterministic integrity verification failed after a correction; the stage is blocked and no pull request can be created.');
      break;
    }
    if (stage.result.status !== 'OK') {
      const kind = classifyClaudeFailure(stage.result);
      attempt.outcome = kind ? 'NOT_RETRYABLE' : 'REVIEW_FAILED';
      attempt.notes.push(`The independent re-review did not complete (${String(stage.result.status).slice(0, 40)}).`);
      finish('STOPPED', kind ? `The re-review failed with ${kind}; it is never retried.` : 'The independent re-review did not complete.');
      break;
    }
    const validation = validateReviewStage({ dir: reviewDir, manualDir, runContext, secretValues, integrity });
    if (validation.errors.length > 0) {
      attempt.outcome = 'REVIEW_FAILED';
      attempt.notes.push(...validation.errors.slice(0, 4).map((e) => `Review validation: ${String(e).slice(0, 200)}`));
      finish('STOPPED', 'The re-review output failed validation and was not used.');
      break;
    }
    review = loadReview();
    findings = classifyReview(review, { writablePaths: writable, round: n });
    attempt.reviewVerdict = review.status;
    attempt.remainingFindings = summarizeFindings(unresolvedFindings(findings.findings));
    copyDir(reviewDir, path.join(attemptDir, 'review'));
    if (review.status === 'APPROVED') { attempt.outcome = 'APPROVED'; finish('APPROVED', `The independent re-review approved the corrected code after ${n} correction attempt(s).`); break; }
    attempt.outcome = review.status === 'BLOCKED' ? 'BLOCKED' : 'CHANGES_REQUIRED';
  }

  if (!finalOutcome) finish('UNRESOLVED', `The correction attempts were exhausted (maximum ${maxAttempts}) with findings still open.`);

  // ---- final identity: executed, reviewed and exported patch must be one and the same -------------------------------------------
  const finalPatchSha256 = patchSha(path.join(execDir, 'final.patch'));
  const executedIdentity = fs.existsSync(path.join(execDir, 'patch-identity.json')) ? readJson(path.join(execDir, 'patch-identity.json')).finalPatchSha256 : null;
  const reviewedPatchSha256 = reviewIntegrity ? reviewIntegrity.identity.finalPatchSha256 : null;
  const identical = Boolean(finalPatchSha256) && finalPatchSha256 === executedIdentity && finalPatchSha256 === reviewedPatchSha256;
  let finalVerdict = fs.existsSync(reviewFile) ? readJson(reviewFile).status : 'NOT_REVIEWED';
  if (!identical) finalVerdict = 'NOT_REVIEWED';
  const unresolved = unresolvedFindings(findings.findings);

  const summary = {
    meta: runContext.meta,
    generatedAt: new Date().toISOString(),
    maxAttempts,
    attemptsUsed: record.attempts.length,
    initialReview,
    attempts: record.attempts,
    finalVerdict,
    finalOutcome: finalOutcome === 'APPROVED' && !identical ? 'UNRESOLVED' : finalOutcome,
    stopReason: (finalOutcome === 'APPROVED' && !identical ? 'The approved review does not refer to the executed patch (patch identity mismatch).' : stopReason).slice(0, 300),
    spentUsd: Number(record.spent.toFixed(4)),
    budgetUsd,
    finalPatchSha256,
    executedPatchSha256: executedIdentity,
    reviewedPatchSha256,
    unresolvedFindings: finalOutcome === 'APPROVED' ? [] : summarizeFindings(unresolved)
  };
  const check = validate('review-loop-summary', summary);
  if (!check.valid) throw new Error(`Internal error: review-loop summary invalid: ${check.errors.join('; ')}`);
  writeJson(path.join(loopDir, 'review-loop-summary.json'), summary);
  return summary;
}

module.exports = { runReviewLoop, buildCorrectionRequest, PROTECTED_DIRS };
