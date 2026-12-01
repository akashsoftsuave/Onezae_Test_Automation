'use strict';

/**
 * Review-driven correction loop (lib/review-loop.js, scripts/review-correct-loop.js) and the trusted integrity verification
 * (lib/integrity.js) that now precedes every independent review.
 *
 * One REAL pipeline run (real scripts, real Cucumber, scripted fake `claude`) is taken to the first review, which asks for changes
 * and, like the real reviewer that had no shell, reports ARTIFACT_INTEGRITY as unverifiable. That state is snapshotted. Most tests
 * clone it and run the real orchestrator in-process with scripted correction / re-review sessions and a scripted Cucumber report
 * (fast, deterministic, no model); the end-to-end tests run the actual scripts and the actual Cucumber suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const { makeTempProject } = require('./fixtures/temp-project');
const { startLoginApp, VALID } = require('./fixtures/login-app');
const { REPO_ROOT, readJson, writeJson } = require('../lib/util');
const { loadRunContext } = require('../lib/run-context');
const { runReviewLoop } = require('../lib/review-loop');
const { runScopedExecution } = require('../lib/scoped-execution');
const { verifyIntegrity, bindIntegrityToReview } = require('../lib/integrity');
const { executeReviewStage } = require('../lib/review-stage');
const { classifyReview } = require('../lib/review-findings');
const { verifyCorrection, snapshotAutomation } = require('../lib/correction-gate');
const { stagePolicy, buildInvocation } = require('../lib/claude-runner');
const { decidePublishing } = require('../lib/publish-decision');
const { planPublish, executePublish } = require('../lib/publish');
const { collectPatch } = require('../lib/patch-tools');
const { renderComment } = require('../lib/comment');
const { validateReviewStage } = require('../lib/stage-validate');

const POC = 'poc/ai-qa-clean-framework';
const POC_BODY = path.join(REPO_ROOT, 'ai-qa', 'poc', 'login-poc-issue-body.md');
const WRITABLE = ['features/', 'pages/', 'step_definitions/', 'utils/'];
const PAGE = 'pages/AdminLoginPage.js';
const TARGET = '    await expect(this.feedback).toContainText(/enter your/i);';
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readText = (file) => fs.readFileSync(file, 'utf8');

// ------------------------------------------------------------------ the real pipeline up to the first review
/**
 * The workflow starts the orchestrators that hold QA credentials WITHOUT them in their environment and pipes them over stdin (`--secrets-stdin`, lib/secret-handover.js).
 * `handover` reproduces that for a real script: the QA variables are removed from the environment and sent as NAME=base64 lines. Used for the executions that
 * spawn Cucumber afterwards (the step that aborted in CI with `uv__close: Assertion 'fd > STDERR_FILENO' failed` when the hand-over closed stdin).
 */
function withHandover(env, args) {
  const names = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD'];
  const stripped = { ...env };
  for (const name of names) delete stripped[name];
  const lines = names.map((n) => `${n}=${Buffer.from(env[n]).toString('base64')}`);
  return { env: stripped, args: [...args, '--secrets-stdin'], input: `${lines.join('\n')}\n` };
}

function run(proj, script, args, env, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(proj.dir, script), ...args], { cwd: proj.dir, env });
    child.stdin.end(input === undefined ? undefined : input);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

function pipelineEnv(proj, app, scenario) {
  return {
    ...process.env,
    GITHUB_ACTIONS: 'true', CI: 'true', RUNNER_TEMP: fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-rt-')),
    AI_QA_CLAUDE_BIN: path.join(proj.dir, 'ai-qa', 'tests', 'fixtures', 'fake-claude.js'), AI_QA_FAKE_SCENARIO: scenario,
    ANTHROPIC_API_KEY: 'sk-ant-fake-e2e-key-zzzzzz', ANTHROPIC_AUTH_TOKEN: 'local-gateway-token-must-not-leak',
    QA_BASE_URL: app.origin, BASE_URL: app.origin, QA_ADMIN_EMAIL: VALID.email, QA_ADMIN_PASSWORD: VALID.password, ADMIN_LANDING_PATH: '/dashboard',
    HEADLESS: 'true', AI_QA_ALLOWED_HOST_PATTERNS: 'qa.example.test', AI_QA_ALLOW_INSECURE_LOCALHOST: 'true',
    SCREENSHOT_PATH: path.join(proj.dir, 'screenshots'), VIDEO_PATH: path.join(proj.dir, 'videos'), GITHUB_RUN_ID: '4242'
  };
}

/** parse -> manual -> automation (extends the feature) -> scoped execution -> trusted integrity + FIRST review (CHANGES_REQUIRED). */
async function pipelineToFirstReview(scenario) {
  const proj = makeTempProject();
  const app = await startLoginApp();
  const env = pipelineEnv(proj, app, scenario);
  const steps = {};
  const sh = async (name, script, args, extra = {}, handover = false) => {
    const merged = { ...env, ...extra };
    const h = handover ? withHandover(merged, args) : { env: merged, args, input: undefined };
    steps[name] = await run(proj, script, h.args, h.env, h.input);
    return steps[name];
  };
  await sh('parse', 'ai-qa/scripts/parse-issue.js', ['--body-file', POC_BODY, '--number', '7', '--author', 'octocat', '--repository', 'acme/onezae', '--run-id', '4242', '--sha', proj.sha, '--skip-github']);
  await sh('manual', 'ai-qa/scripts/run-stage.js', ['--stage', 'manual', '--browser-mode', 'controlled-adapter']);
  await sh('sanitizeManual', 'ai-qa/scripts/sanitize-dir.js', ['--dir', 'ai-qa-out/manual']);
  await sh('validateManual', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'manual', '--finalize']);
  await sh('automation', 'ai-qa/scripts/run-stage.js', ['--stage', 'automation']);
  await sh('validateAutomation', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'automation']);
  const patch = path.join(proj.dir, 'ai-qa-out', 'automation', 'automation.patch');
  proj.git('checkout', '--', '.'); // the workflow applies the verified patch on a clean checkout
  if (fs.existsSync(patch) && fs.statSync(patch).size > 0) proj.git('apply', patch);
  await sh('execute', 'ai-qa/scripts/run-scoped-tests.js', [], {}, true); // credentials over stdin, exactly as job 8 starts it
  await sh('review', 'ai-qa/scripts/run-stage.js', ['--stage', 'review']);
  await sh('validateReview', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'review']);
  await sh('outcome', 'ai-qa/scripts/review-status.js', []);
  return { proj, app, env, steps, sh, out: (...p) => path.join(proj.dir, 'ai-qa-out', ...p) };
}

function cloneProject(from) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-loop-'));
  fs.cpSync(from, dir, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  return { dir, git, out: (...p) => path.join(dir, 'ai-qa-out', ...p) };
}

let snapshot; // the project after the first review, before any correction (set by the first end-to-end test)
const snapshotReady = new Promise((resolve, reject) => { snapshot = { resolve, reject }; });
snapshotReady.catch(() => {}); // each test that needs the snapshot awaits (and so observes) it

// ------------------------------------------------------------------ in-process harness
const requirementIds = [1, 2, 3, 4, 5].map((n) => `REQ-LOGIN-00${n}`);

function reviewDoc(runMeta, status, { findings = [], integrity = 'PASS' } = {}) {
  const checks = ['REQUIREMENT_COVERAGE', 'MANUAL_EXECUTION_EVIDENCE', 'TRACEABILITY', 'SKILL_COMPLIANCE', 'SECURITY_COMPLIANCE', 'ARTIFACT_INTEGRITY'].map((id) => ({ id, name: id, result: id === 'ARTIFACT_INTEGRITY' ? integrity : 'PASS', evidence: 'checked' }));
  return { meta: runMeta, status, summary: `scripted ${status}`, checks, findings, requirementCoverage: requirementIds.map((requirementId) => ({ requirementId, covered: true, note: '' })), applicationDefectsAcknowledged: [] };
}

const FINDING_FIXABLE = { severity: 'MEDIUM', kind: 'AUTOMATION_QUALITY', file: PAGE, line: 62, issue: 'The required-field check does not assert the password field.', impact: 'A regression would pass unnoticed.', fix: 'Assert the password field too.', preExisting: false };
const FINDING_PROCESS = { severity: 'LOW', kind: 'PROCESS', file: 'ai-qa-out/automation/agent-handoff.json', issue: 'Generation notes say tests were not executed.', impact: 'Misleading wording.', fix: 'Report stages separately.', preExisting: false };

const EDITS = {
  addAssertion: (dir) => { const f = path.join(dir, PAGE); fs.writeFileSync(f, readText(f).replace(TARGET, `${TARGET}\n    await expect(this.passwordInput).toBeVisible();`)); },
  comment: (dir) => { const f = path.join(dir, PAGE); fs.writeFileSync(f, readText(f).replace(TARGET, `${TARGET}\n    // rationale ${crypto.randomUUID()}`)); },
  removeAssertion: (dir) => { const f = path.join(dir, PAGE); fs.writeFileSync(f, readText(f).replace(`${TARGET}\n`, '')); },
  readSecret: (dir) => { const f = path.join(dir, PAGE); fs.writeFileSync(f, readText(f).replace(TARGET, `${TARGET}\n    const leaked = process.env.ANTHROPIC_API_KEY;`)); },
  touchProtected: (dir) => { fs.appendFileSync(path.join(dir, 'support', 'hooks.js'), '\n// tampered\n'); fs.appendFileSync(path.join(dir, 'ai-qa-out', 'manual', 'requirements.json'), '\n'); },
  nothing: () => {}
};

/**
 * Runs the REAL orchestrator on a clone of the snapshot. `corrections[i]` is the i-th correction session (a function that edits the
 * clone and returns the session result, or an object), `reviews[i]` the verdict of the i-th re-review. Cucumber is scripted: the
 * scoped re-execution is real (patch gate, zero-scenario protection, identity record) but the browser report is canned.
 */
async function loopOn(proj, { corrections = [], reviews = [], execution = 'pass', budgetUsd, costs = { correction: 0.5, review: 0.3 }, limitsPatch = {} }) {
  const dir = proj.dir;
  const outRoot = path.join(dir, 'ai-qa-out');
  const runContext = loadRunContext(dir);
  const limits = { ...readJson(path.join(dir, 'ai-qa', 'config', 'limits.json')), ...limitsPatch, ...(budgetUsd ? { maxReviewLoopBudgetUsd: budgetUsd } : {}) };
  const automation = readJson(path.join(outRoot, 'automation', 'automation-result.json'));
  const manualResults = readJson(path.join(outRoot, 'manual', 'manual-execution-results.json'));
  const requirements = readJson(path.join(outRoot, 'manual', 'requirements.json'));
  const calls = { correction: 0, review: 0, execute: 0, stages: [] };
  const report = () => [{ elements: automation.executionTags.map((tag, i) => ({
    type: 'scenario', name: `s${i}`, tags: [{ name: tag }],
    steps: [{ keyword: 'Given ', name: 'x', result: execution === 'fail' && i === 0 ? { status: 'failed', error_message: 'TypeError: this.thing is not a function' } : { status: 'passed' } }]
  })) }];
  const executeScoped = ({ outDir }) => {
    calls.execute += 1;
    return runScopedExecution({
      runContext, automation, manualResults, requirements, limits, outDir, maxCorrections: 0, corrector: null, repoRoot: dir, log: () => {},
      runner: () => ({ exitCode: 0, log: '', report: report() }),
      saver: ({ attemptDir }) => { fs.mkdirSync(attemptDir, { recursive: true }); writeJson(path.join(attemptDir, 'cucumber-report.json'), report()); }
    });
  };
  const claude = async ({ stage, outDir }) => {
    calls.stages.push(stage);
    if (stage === 'correction') {
      const step = corrections[calls.correction];
      calls.correction += 1;
      const outcome = typeof step === 'function' ? step(dir) : step;
      return { status: 'OK', costUsd: costs.correction, structured: { status: 'READY', summary: 's', outputs: [], openQuestions: [], blockers: [] }, ...(outcome || {}) };
    }
    const verdict = reviews[calls.review] || { status: 'APPROVED' };
    calls.review += 1;
    if (verdict.fail) return { status: 'FAILED', reason: verdict.fail, costUsd: costs.review };
    fs.mkdirSync(outDir, { recursive: true });
    writeJson(path.join(outDir, 'review-result.json'), reviewDoc(runContext.meta, verdict.status, { findings: verdict.findings || [], integrity: 'FAIL' }));
    return { status: 'OK', costUsd: costs.review, structured: { status: 'READY', summary: 's', outputs: ['review-result.json'], openQuestions: [], blockers: [] } };
  };
  const summary = await runReviewLoop({
    outRoot, repoRoot: dir, runContext, limits, executeScoped, claude,
    correctionPromptFile: path.join(dir, 'ai-qa', 'prompts', 'review-correction.md'), reviewPromptFile: path.join(dir, 'ai-qa', 'prompts', 'review.md')
  });
  return { summary, calls, outRoot, runContext };
}

const needsFor = (loopOutcome) => {
  const ok = (outputs = {}) => ({ result: 'success', outputs });
  return {
    'validate-issue': ok({ authorized: 'true', valid: 'true', status: 'ACCEPTED' }), 'environment-preflight': ok({ ok: 'true' }), 'claude-connectivity': ok({ ok: 'true', status: 'PASS' }),
    'browser-connectivity': ok({ ok: 'true' }), 'manual-testing-agent': ok({ status: 'OK' }), 'validate-manual-artifacts': ok({ valid: 'true' }),
    'automation-generation-agent': ok({ valid: 'true' }), 'automation-execution': ok({ status: 'PASSED' }), 'review-agent': ok({ status: 'CHANGES_REQUIRED', correctable: 'true' }),
    'review-correction': loopOutcome ? ok({ outcome: loopOutcome }) : { result: 'skipped', outputs: {} }
  };
};
const decide = (proj, loopOutcome) => decidePublishing({ needs: needsFor(loopOutcome), outRoot: path.join(proj.dir, 'ai-qa-out'), issueNumber: 7, runId: '4242', writablePaths: WRITABLE });
const pageText = (proj) => readText(path.join(proj.dir, PAGE));

async function freshClone() {
  await snapshotReady;
  return cloneProject(snapshot.dir);
}

// =================================================================================================================
// 1. END TO END (real scripts, real Cucumber): initial rejection -> correction -> re-execution -> approval -> publishing decision
// =================================================================================================================
test('e2e: the first review asks for changes; a trusted integrity result replaces the reviewer\'s unverifiable integrity check; then correction, re-execution, independent approval', { timeout: 900000 }, async () => {
  let r;
  try {
    r = await pipelineToFirstReview('loop-success');
    for (const name of ['parse', 'manual', 'validateManual', 'automation', 'validateAutomation', 'execute', 'review', 'validateReview', 'outcome']) assert.equal(r.steps[name].status, 0, `${name}\n${r.steps[name].out}`);
  } catch (error) {
    snapshot.reject(error);
    throw error;
  }
  // Freeze the state before any correction for the in-process tests.
  snapshot.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-loop-base-'));
  fs.cpSync(r.proj.dir, snapshot.dir, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
  snapshot.resolve();


  try {
    // The first review: CHANGES_REQUIRED. The (shell-less) reviewer said ARTIFACT_INTEGRITY could not be verified; the pipeline's
    // deterministic verification ran BEFORE the reviewer and its result is what the review now carries.
    const first = readJson(r.out('review', 'review-result.json'));
    assert.equal(first.status, 'CHANGES_REQUIRED');
    assert.equal(first.checks.find((c) => c.id === 'ARTIFACT_INTEGRITY').result, 'PASS', 'set from the trusted verification, not from the reviewer');
    assert.match(first.checks.find((c) => c.id === 'ARTIFACT_INTEGRITY').evidence, /Verified deterministically by the trusted pipeline/);
    const trusted = readJson(r.out('integrity', 'integrity-verification.json'));
    assert.equal(trusted.overall, 'PASS');
    assert.deepEqual(trusted.checks.map((c) => c.id), ['ISSUE_CONTEXT', 'MANUAL_MANIFEST', 'MANUAL_SCHEMAS', 'AUTOMATION_ARTIFACTS', 'AUTOMATION_PATCH', 'EXECUTION_ARTIFACTS', 'CODE_IDENTITY']);
    assert.ok(trusted.checks.every((c) => c.result === 'PASS'), JSON.stringify(trusted.checks));
    assert.equal(trusted.identity.finalPatchSha256, trusted.identity.workingTreePatchSha256, 'the checkout equals the executed final patch');
    assert.deepEqual(readJson(r.out('review', 'integrity-verification.json')), trusted, 'the attestation next to the review is the trusted one');
    assert.match(r.steps.outcome.out, /review status: CHANGES_REQUIRED; correctable: true/);
    // The reviewer never had a shell: only the validator and read-only git are allowed, and it may write only under ai-qa-out/review.
    const tools = readText(r.out('fake-claude-tools.log')).split('\n').filter((l) => /^review-agent/.test(l));
    assert.equal(tools.length, 1);
    assert.ok(!/(^|[ ,])Bash(,|$)/.test(tools[0]), 'no unrestricted Bash');
    assert.ok(!/Write\(\.\/(features|pages|step_definitions|utils)/.test(tools[0]), 'the reviewer cannot write source');
    const originalPatch = readText(r.out('execution', 'final.patch'));

    // ---- the real loop: real correction/review sessions (fake binary), real Cucumber re-execution -------------------------------
    const loop = await r.sh('loop', 'ai-qa/scripts/review-correct-loop.js', [], {}, true); // credentials over stdin, exactly as job 9b starts it
    assert.equal(loop.status, 0, loop.out);
    assert.match(loop.out, /review loop: APPROVED; final verdict APPROVED; attempts 1\/2/);
    const summary = readJson(r.out('review-loop', 'review-loop-summary.json'));
    assert.equal(summary.finalOutcome, 'APPROVED');
    assert.equal(summary.attemptsUsed, 1);
    assert.equal(summary.attempts[0].outcome, 'APPROVED');
    assert.deepEqual(summary.attempts[0].correctedFiles, [PAGE]);
    assert.equal(summary.attempts[0].execution.finalStatus, 'PASSED');
    assert.ok(summary.attempts[0].execution.scenarios >= 5 && summary.attempts[0].execution.passed === summary.attempts[0].execution.scenarios);
    assert.equal(summary.attempts[0].integrity, 'PASS');
    assert.equal(summary.initialReview.verdict, 'CHANGES_REQUIRED');
    assert.deepEqual(summary.initialReview.findings.map((f) => f.disposition), ['FIXABLE', 'NOT_AUTOMATION_FIXABLE']);
    assert.equal(summary.attempts[0].eligibleFindingIds.length, 1, 'only the fixable finding went to the correction agent');
    assert.ok(summary.spentUsd > 0 && summary.spentUsd <= summary.budgetUsd);

    // The page object really changed (an assertion was added), the final patch is the corrected code and all three hashes agree.
    assert.match(pageText(r.proj), /toBeVisible\(\);\n/);
    const finalPatch = readText(r.out('execution', 'final.patch'));
    assert.notEqual(finalPatch, originalPatch);
    assert.match(finalPatch, /diff --git a\/pages\/AdminLoginPage\.js/);
    assert.deepEqual([summary.finalPatchSha256, summary.executedPatchSha256, summary.reviewedPatchSha256], [sha(finalPatch), sha(finalPatch), sha(finalPatch)]);
    // Nothing earlier was overwritten.
    assert.equal(readText(r.out('review-loop', 'attempt-0', 'execution', 'final.patch')), originalPatch);
    assert.equal(readJson(r.out('review-loop', 'attempt-0', 'review', 'review-result.json')).status, 'CHANGES_REQUIRED');
    assert.ok(fs.existsSync(r.out('review-loop', 'attempt-1', 'review-findings.json')));
    assert.ok(fs.existsSync(r.out('review-loop', 'attempt-1', 'execution', 'attempt-0', 'cucumber-report.json')));
    // The final review is the independent re-review's approval, validated against the trusted integrity result.
    assert.equal(readJson(r.out('review', 'review-result.json')).status, 'APPROVED');
    const validate = await r.sh('validateFinalReview', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'review']);
    assert.equal(validate.status, 0, validate.out);
    // Sessions: the correction ran in review-correction mode; the second review had no shell either.
    const invoked = readText(r.out('fake-claude-invocations.log')).split('\n').filter(Boolean);
    assert.deepEqual(invoked.filter((l) => /review/.test(l)).map((l) => l.trim()), ['review-agent', 'automation-generation-agent review-correction', 'review-agent']);
    for (const line of readText(r.out('fake-claude-tools.log')).split('\n').filter((l) => /^review-agent/.test(l))) assert.ok(!/(^|[ ,])Bash(,|$)/.test(line), line);

    // ---- publishing: the final, corrected, reviewed, executed patch is eligible and nothing else ------------------------------
    const needs = JSON.stringify(needsFor('APPROVED'));
    const publish = await r.sh('publish', 'ai-qa/scripts/publish.js', ['--issue', '7', '--run-id', '4242', '--repository', 'acme/onezae', '--base', 'main', '--dry-run'], { AI_QA_NEEDS_JSON: needs });
    assert.equal(publish.status, 0, publish.out);
    const decision = readJson(r.out('publishing', 'publishing-decision.json'));
    assert.deepEqual([decision.decision, decision.prStatus, decision.createPr], ['COMMENT_AND_DRAFT_PR', 'ELIGIBLE', true], publish.out);
    assert.ok(decision.patch.files.includes(PAGE) && decision.patch.files.includes('features/AdminLogin.feature'));
    assert.equal(decision.patch.sha256, sha(finalPatch));
    for (const id of ['correction', 'identity', 'integrity', 'review', 'execution']) assert.equal(decision.gates.find((g) => g.id === id).result, 'PASS', id);
    assert.match(publish.out, /Review-driven correction/);
    assert.match(publish.out, /Original review findings \(preserved\)/);
  } finally {
    await r.app.close();
  }
});

// =================================================================================================================
// 2. IN-PROCESS: the orchestrator on clones of the first-review state
// =================================================================================================================
test('loop: success - the corrected code is re-executed, integrity-verified and independently approved; the decision allows a draft PR that targets the POC branch', { timeout: 300000 }, async () => {
  const proj = await freshClone();
  const original = readText(proj.out('execution', 'final.patch'));
  const { summary, calls } = await loopOn(proj, { corrections: [EDITS.addAssertion], reviews: [{ status: 'APPROVED' }] });
  assert.equal(summary.finalOutcome, 'APPROVED');
  assert.deepEqual(calls.stages, ['correction', 'review']);
  assert.equal(calls.execute, 1);
  assert.deepEqual(summary.attempts.map((a) => a.outcome), ['APPROVED']);
  assert.equal(summary.attempts[0].integrity, 'PASS');
  assert.notEqual(summary.finalPatchSha256, sha(original));
  assert.equal(readJson(proj.out('execution', 'execution-summary.json')).corrections.used, readJson(proj.out('review-loop', 'attempt-0', 'execution', 'execution-summary.json')).corrections.used + 1);
  assert.match(readJson(proj.out('execution', 'execution-summary.json')).notes.join(' '), /review-driven correction attempt 1/);

  const decision = decide(proj, 'APPROVED');
  assert.deepEqual([decision.decision, decision.prStatus], ['COMMENT_AND_DRAFT_PR', 'ELIGIBLE'], JSON.stringify(decision.reasons));
  assert.equal(decision.gates.find((g) => g.id === 'correction').result, 'PASS');

  // Draft PR delivery from a clean checkout of the tested commit: branched from the POC branch, targeting it, never main.
  proj.git('checkout', '-q', '--', '.');
  proj.git('clean', '-fdq', '--', 'features', 'pages', 'step_definitions');
  proj.git('checkout', '-q', '-b', POC);
  const head = proj.git('rev-parse', 'HEAD').trim();
  const plan = planPublish({ decision, issueNumber: 7, runId: '4242', outRoot: proj.out(), writablePaths: WRITABLE });
  assert.equal(plan.create, true, plan.reasons.join());
  const network = [];
  const result = executePublish({
    plan, issueNumber: 7, runId: '4242', repository: 'acme/onezae', baseBranch: POC, checkoutRef: POC, checkoutRefType: 'branch', checkoutSha: head, title: 'T', bodyFile: 'b.md',
    exec: (file, args) => { if ((file === 'git' && args[0] === 'push') || file === 'gh') { network.push([file, ...args]); return file === 'gh' ? 'https://github.com/acme/onezae/pull/21\n' : ''; } return execFileSync(file, args, { cwd: proj.dir, encoding: 'utf8' }); }
  });
  assert.equal(result.prUrl, 'https://github.com/acme/onezae/pull/21');
  const pr = network.find(([file]) => file === 'gh');
  assert.equal(pr[pr.indexOf('--base') + 1], POC);
  assert.ok(pr.includes('--draft') && !pr.includes('main'));
  assert.equal(proj.git('rev-parse', 'HEAD~1').trim(), head, 'the branch starts at the tested POC commit');
  assert.deepEqual(proj.git('diff', '--name-only', 'HEAD~1', 'HEAD').split(/\r?\n/).filter(Boolean).sort(), [PAGE, 'features/AdminLogin.feature'].sort(), 'the corrected files are in the PR');
  assert.match(proj.git('show', `HEAD:${PAGE}`), /passwordInput\)\.toBeVisible/, 'the PR carries the corrected code, not the first version');
  const body = renderComment({ issueNumber: 7, runId: '4242', repository: 'acme/onezae', needs: needsFor('APPROVED'), outRoot: proj.out(), decision, prUrl: result.prUrl, branch: result.branch, baseBranch: POC });
  assert.match(body, /✅ \*\*DELIVERED\*\* — draft pull request https:\/\/github.com\/acme\/onezae\/pull\/21/);
  assert.match(body, new RegExp(`target \`${POC}\``));
  assert.match(body, /### Review-driven correction/);
});

test('loop: two unsuccessful correction attempts => UNRESOLVED, every attempt recorded, findings preserved, no PR and an issue comment with the unresolved findings', { timeout: 300000 }, async () => {
  const proj = await freshClone();
  const { summary, calls } = await loopOn(proj, {
    corrections: [EDITS.comment, EDITS.comment],
    reviews: [{ status: 'CHANGES_REQUIRED', findings: [FINDING_FIXABLE, FINDING_PROCESS] }, { status: 'CHANGES_REQUIRED', findings: [FINDING_FIXABLE, FINDING_PROCESS] }]
  });
  assert.equal(summary.finalOutcome, 'UNRESOLVED');
  assert.equal(summary.attemptsUsed, 2, 'never more than two');
  assert.equal(calls.correction, 2);
  assert.deepEqual(summary.attempts.map((a) => a.outcome), ['CHANGES_REQUIRED', 'CHANGES_REQUIRED']);
  assert.match(summary.stopReason, /exhausted \(maximum 2\)/);
  assert.equal(summary.finalVerdict, 'CHANGES_REQUIRED');
  assert.equal(summary.initialReview.findings.length, 2, 'the original findings are preserved');
  assert.equal(summary.attempts[1].originalFindings.length, 2);
  assert.ok(summary.unresolvedFindings.some((f) => f.disposition === 'FIXABLE'));
  assert.ok(fs.existsSync(proj.out('review-loop', 'attempt-1', 'previous-review', 'review-result.json')), 'each earlier review is kept');
  assert.ok(fs.existsSync(proj.out('review-loop', 'attempt-2', 'execution', 'execution-summary.json')));

  const decision = decide(proj, 'UNRESOLVED');
  assert.equal(decision.createPr, false);
  assert.equal(decision.decision, 'COMMENT_ONLY');
  assert.ok(decision.reasons.some((r) => r.code === 'REVIEW_CORRECTION_EXHAUSTED'), JSON.stringify(decision.reasons));
  assert.ok(decision.reasons.some((r) => r.code === 'REVIEW_REJECTED'));
  assert.equal(decision.primaryReason.code, 'REVIEW_CORRECTION_EXHAUSTED');
  const plan = planPublish({ decision, issueNumber: 7, runId: '4242', outRoot: proj.out(), writablePaths: WRITABLE });
  assert.equal(plan.create, false);
  const body = renderComment({ issueNumber: 7, runId: '4242', repository: 'acme/onezae', needs: needsFor('UNRESOLVED'), outRoot: proj.out(), decision });
  assert.match(body, /Unresolved findings \(no pull request was created\)/);
  assert.match(body, /does not assert the password field/);
  assert.match(body, /⛔ \*\*NOT DELIVERED\*\*/);
  assert.match(body, /Job completion is not delivery/);
});

test('loop: a correction session that fails is rolled back and retried at most once more; authentication and quota failures are never retried', async () => {
  const proj = await freshClone();
  const before = pageText(proj);
  const failed = await loopOn(proj, { corrections: [{ status: 'FAILED', reason: 'Claude reported an error: tool crashed' }, { status: 'TIMEOUT', reason: 'Stage correction exceeded 15 minutes' }] });
  assert.equal(failed.summary.finalOutcome, 'UNRESOLVED');
  assert.deepEqual(failed.summary.attempts.map((a) => a.outcome), ['CORRECTION_FAILED', 'CORRECTION_FAILED']);
  assert.equal(failed.calls.execute, 0, 'nothing is executed for a session that failed');
  assert.equal(failed.calls.review, 0);
  assert.equal(pageText(proj), before, 'the working tree is exactly as before');

  for (const [reason, status] of [['authentication failed: invalid API key (401)', 'FAILED'], ['rate limit exceeded: usage limit reached', 'FAILED'], ['PENDING_CONFIGURATION', 'PENDING_CONFIGURATION']]) {
    const p = await freshClone();
    const result = await loopOn(p, { corrections: [{ status, reason }, { status: 'OK' }] });
    assert.equal(result.calls.correction, 1, `${reason}: no second attempt`);
    assert.equal(result.summary.attempts[0].outcome, 'NOT_RETRYABLE');
    assert.equal(result.summary.finalOutcome, 'STOPPED');
    assert.equal(decide(p, 'STOPPED').createPr, false);
  }
  // A failing re-review session is not retried either, and is never treated as an approval.
  const p = await freshClone();
  const result = await loopOn(p, { corrections: [EDITS.addAssertion], reviews: [{ fail: 'authentication failed 401' }] });
  assert.equal(result.summary.attempts[0].outcome, 'NOT_RETRYABLE');
  assert.notEqual(result.summary.finalVerdict, 'APPROVED');
  assert.equal(decide(p, 'STOPPED').createPr, false);
});

test('loop: an unchanged correction (no file touched) never reaches execution or review and consumes an attempt', async () => {
  const proj = await freshClone();
  const { summary, calls } = await loopOn(proj, { corrections: [EDITS.nothing, EDITS.nothing] });
  assert.deepEqual(summary.attempts.map((a) => a.outcome), ['NO_CHANGE', 'NO_CHANGE']);
  assert.equal(summary.finalOutcome, 'UNRESOLVED');
  assert.deepEqual([calls.execute, calls.review], [0, 0]);
});

test('loop: credential access and protected-file edits are rejected, undone and never retried', { timeout: 300000 }, async () => {
  // A forbidden environment read added to the page object is stopped by the patch security gate BEFORE anything runs with QA credentials.
  const secret = await freshClone();
  const original = pageText(secret);
  const a = await loopOn(secret, { corrections: [EDITS.readSecret, EDITS.addAssertion] });
  assert.equal(a.summary.attempts[0].outcome, 'CORRECTION_REJECTED');
  assert.match(a.summary.attempts[0].notes.join(' '), /patch security gate/);
  assert.equal(a.summary.finalOutcome, 'STOPPED');
  assert.equal(a.calls.correction, 1, 'a prohibited action is not retried');
  assert.deepEqual([a.calls.execute, a.calls.review], [0, 0]);
  assert.equal(pageText(secret), original, 'the forbidden read did not survive');
  assert.equal(decide(secret, 'STOPPED').createPr, false);

  // Editing the protected framework (support/) or the manual evidence: detected, restored byte for byte, and the loop stops.
  const prot = await freshClone();
  const hooksBefore = readText(path.join(prot.dir, 'support', 'hooks.js'));
  const reqBefore = readText(prot.out('manual', 'requirements.json'));
  const b = await loopOn(prot, { corrections: [EDITS.touchProtected, EDITS.addAssertion] });
  assert.equal(b.summary.attempts[0].outcome, 'CORRECTION_REJECTED');
  assert.match(b.summary.attempts[0].notes.join(' '), /support\/hooks\.js is outside the writable automation areas/);
  assert.match(b.summary.attempts[0].notes.join(' '), /protected evidence was modified/);
  assert.equal(b.summary.finalOutcome, 'STOPPED');
  assert.equal(b.calls.correction, 1);
  assert.equal(readText(path.join(prot.dir, 'support', 'hooks.js')), hooksBefore);
  assert.equal(readText(prot.out('manual', 'requirements.json')), reqBefore);
  assert.equal(prot.git('status', '--porcelain', '--', 'support').trim(), '', 'the framework is untouched');
});

test('loop: assertion weakening is rejected and rolled back (the correction can only add or strengthen)', async () => {
  const proj = await freshClone();
  const original = pageText(proj);
  const { summary, calls } = await loopOn(proj, { corrections: [EDITS.removeAssertion, EDITS.removeAssertion] });
  assert.deepEqual(summary.attempts.map((a) => a.outcome), ['CORRECTION_REJECTED', 'CORRECTION_REJECTED']);
  assert.match(summary.attempts[0].notes.join(' '), /assertions were removed/);
  assert.equal(pageText(proj), original, 'the removed assertion is back');
  assert.deepEqual([calls.execute, calls.review], [0, 0], 'weakened code is never executed or reviewed');
  assert.equal(summary.finalOutcome, 'UNRESOLVED');
  assert.equal(decide(proj, 'UNRESOLVED').createPr, false);
});

test('correction gate: assertions, scenarios, tags, steps, skips, swallowed failures, emptied and deleted files are all caught; real improvements pass', () => {
  const run = (before, after, extra = {}) => verifyCorrection({ before: new Map(Object.entries(before)), after: new Map(Object.entries(after)), ...extra });
  const page = 'class P {\n  async a() {\n    await expect(x).toBeVisible();\n    await expect(y).toHaveText(/a/);\n  }\n}\n';
  assert.equal(run({ 'pages/P.js': page }, { 'pages/P.js': `${page}// rationale\n` }).ok, true, 'a comment is fine');
  assert.equal(run({ 'pages/P.js': page }, { 'pages/P.js': page.replace('  }\n', '    await expect(z).toBeVisible();\n  }\n') }).ok, true, 'an added assertion is fine');
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': page.replace('    await expect(y).toHaveText(/a/);\n', '') }).problems.join(), /assertions were removed/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': page.replace('await expect(x).toBeVisible();', 'test.skip();') }).problems.join(), /assertions were removed|skip/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': `${page}it.skip('x', () => {});\n` }).problems.join(), /skip\/ignore\/pending marker/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': `${page}await thing().catch(() => {});\n` }).problems.join(), /swallowed/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': `${page}try { y(); } catch (e) {}\n` }).problems.join(), /swallowed/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': '   \n' }).problems.join(), /emptied/);
  assert.match(run({ 'pages/P.js': page }, {}).problems.join(), /deleted/);
  const feature = 'Feature: f\n\n  @A-1 @Regression\n  Scenario: one\n    Given g\n    Then t\n    And u\n\n  @A-2\n  Scenario: two\n    Then v\n';
  assert.equal(run({ 'features/F.feature': feature }, { 'features/F.feature': `${feature}    And w\n` }).ok, true);
  assert.match(run({ 'features/F.feature': feature }, { 'features/F.feature': feature.replace('    And u\n', '') }).problems.join(), /Then\/And\/But steps were removed/);
  assert.match(run({ 'features/F.feature': feature }, { 'features/F.feature': feature.replace('  @A-2\n  Scenario: two\n    Then v\n', '') }).problems.join(), /scenario was removed/);
  assert.match(run({ 'features/F.feature': feature }, { 'features/F.feature': feature.replace('@A-1 @Regression', '@A-1') }).problems.join(), /tag @Regression was removed/);
  assert.match(run({ 'features/F.feature': feature }, { 'features/F.feature': feature.replace('@A-2', '@A-2 @skip') }).problems.join(), /skip\/ignore\/pending marker/);
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': page, 'features/N.feature': '@wip\nScenario: n\n' }).problems.join(), /skip\/ignore\/pending marker/, 'a new file cannot hide a skip either');
  // Protected evidence.
  assert.match(run({ 'pages/P.js': page }, { 'pages/P.js': page }, { protectedBefore: { 'manual/requirements.json': 'a' }, protectedAfter: { 'manual/requirements.json': 'b' } }).problems.join(), /protected evidence was modified/);
  assert.equal(run({ 'pages/P.js': page }, { 'pages/P.js': page }).empty, true);
});

test('loop: the total cost across attempts is bounded, and an unaffordable attempt is not started', async () => {
  const cheap = await freshClone();
  const a = await loopOn(cheap, { budgetUsd: 3, corrections: [EDITS.addAssertion] });
  assert.equal(a.calls.correction, 0, 'a correction plus a review could exceed the ceiling, so nothing runs');
  assert.equal(a.summary.attempts[0].outcome, 'COST_BUDGET_EXHAUSTED');
  assert.equal(a.summary.finalOutcome, 'UNRESOLVED');
  const second = await freshClone();
  const b = await loopOn(second, { budgetUsd: 11, costs: { correction: 5, review: 5 }, corrections: [EDITS.comment, EDITS.comment], reviews: [{ status: 'CHANGES_REQUIRED', findings: [FINDING_FIXABLE] }, { status: 'CHANGES_REQUIRED', findings: [FINDING_FIXABLE] }] });
  assert.deepEqual(b.summary.attempts.map((x) => x.outcome), ['CHANGES_REQUIRED', 'COST_BUDGET_EXHAUSTED']);
  assert.equal(b.calls.correction, 1);
  assert.ok(b.summary.spentUsd <= b.summary.budgetUsd);
});

test('loop: findings are separated - application defects, security, report-only and pre-existing findings are never sent to the correction agent', async () => {
  const fixable = { ...FINDING_FIXABLE };
  const review = reviewDoc({}, 'CHANGES_REQUIRED', { findings: [fixable, { ...FINDING_FIXABLE, kind: 'APPLICATION_DEFECT', issue: 'App bug' }, { ...FINDING_PROCESS }, { ...FINDING_FIXABLE, preExisting: true, issue: 'old' }, { ...FINDING_FIXABLE, file: 'support/hooks.js', issue: 'framework' }] });
  const c = classifyReview(review, { writablePaths: WRITABLE });
  assert.deepEqual(c.findings.map((f) => f.disposition), ['FIXABLE', 'APPLICATION_DEFECT', 'NOT_AUTOMATION_FIXABLE', 'PRE_EXISTING', 'NOT_AUTOMATION_FIXABLE']);
  assert.equal(c.correctable, true);
  assert.deepEqual(c.fixable.map((f) => f.id), ['RF-0-1']);
  const security = classifyReview(reviewDoc({}, 'CHANGES_REQUIRED', { findings: [fixable, { ...FINDING_FIXABLE, kind: 'SECURITY', issue: 'reads a token' }] }), { writablePaths: WRITABLE });
  assert.equal(security.correctable, false, 'a security finding blocks any correction');
  assert.equal(security.reason, 'SECURITY_FINDING');
  assert.equal(classifyReview(reviewDoc({}, 'CHANGES_REQUIRED', { findings: [FINDING_PROCESS] }), { writablePaths: WRITABLE }).reason, 'NO_FIXABLE_FINDING');
  assert.equal(classifyReview(reviewDoc({}, 'APPROVED'), { writablePaths: WRITABLE }).reason, 'REVIEW_APPROVED');
  assert.equal(classifyReview(reviewDoc({}, 'BLOCKED'), { writablePaths: WRITABLE }).correctable, false);

  const proj = await freshClone();
  const { summary, calls } = await loopOn(proj, { corrections: [EDITS.addAssertion], reviews: [{ status: 'APPROVED' }] });
  assert.equal(summary.finalOutcome, 'APPROVED');
  const sent = readJson(proj.out('review-loop', 'attempt-1', 'review-findings.json'));
  assert.deepEqual(sent.eligibleFindings.map((f) => f.file), [PAGE]);
  assert.ok(sent.notForCorrection.some((f) => f.disposition === 'NOT_AUTOMATION_FIXABLE'), 'the report-only finding is listed as not for correction');
  assert.ok(sent.evidence.requirements.endsWith('manual/requirements.json') && sent.evidence.currentPatch.endsWith('execution/final.patch'));
  assert.equal(calls.correction, 1);
});

test('loop: a failing re-execution of the corrected code is never reviewed or approved', async () => {
  const proj = await freshClone();
  const { summary, calls } = await loopOn(proj, { corrections: [EDITS.addAssertion], execution: 'fail', reviews: [{ status: 'APPROVED' }] });
  assert.equal(summary.attempts[0].outcome, 'EXECUTION_FAILED');
  assert.equal(calls.review, 0);
  assert.notEqual(summary.finalOutcome, 'APPROVED');
  assert.equal(decide(proj, summary.finalOutcome).createPr, false);
});

// =================================================================================================================
// 3. DETERMINISTIC INTEGRITY VERIFICATION
// =================================================================================================================
test('integrity: the trusted verification passes on the real first-review state and fails closed on every kind of tampering', { timeout: 300000 }, async () => {
  const base = await freshClone();
  const ctx = (p) => loadRunContext(p.dir);
  const verify = (p) => verifyIntegrity({ outRoot: p.out(), repoRoot: p.dir, runContext: ctx(p) });
  const ok = verify(base);
  assert.equal(ok.overall, 'PASS', JSON.stringify(ok.checks.filter((c) => c.result === 'FAIL')));
  assert.equal(ok.checks.length, 7);
  assert.ok(ok.stageFacts.scopedExecution.scenarios >= 5 && ok.stageFacts.scopedExecution.finalStatus === 'PASSED', 'the authoritative execution result is stated for the reviewer');
  assert.match(ok.stageFacts.automationGeneration.note, /generation finished/);
  const failing = (result) => result.checks.filter((c) => c.result === 'FAIL').map((c) => c.id);

  const manual = await freshClone();
  fs.appendFileSync(manual.out('manual', 'requirements.json'), ' ');
  assert.deepEqual(failing(verify(manual)).includes('MANUAL_MANIFEST'), true, 'a changed manual artifact breaks the manifest hash');

  const schema = await freshClone();
  writeJson(schema.out('manual', 'defects.json'), { meta: ctx(schema).meta, defects: 'nope' });
  assert.ok(failing(verify(schema)).includes('MANUAL_SCHEMAS'));

  const patch = await freshClone();
  fs.appendFileSync(patch.out('execution', 'final.patch'), '\n');
  const patchFailures = failing(verify(patch));
  assert.ok(patchFailures.includes('EXECUTION_ARTIFACTS') && patchFailures.includes('CODE_IDENTITY'), patchFailures.join());

  const code = await freshClone();
  EDITS.addAssertion(code.dir); // the checkout is no longer the executed code
  assert.deepEqual(failing(verify(code)), ['CODE_IDENTITY']);

  const evidence = await freshClone();
  fs.rmSync(evidence.out('execution', 'attempt-0', 'cucumber-report.json'));
  assert.ok(failing(verify(evidence)).includes('EXECUTION_ARTIFACTS'));

  const identity = await freshClone();
  const record = readJson(identity.out('execution', 'patch-identity.json'));
  writeJson(identity.out('execution', 'patch-identity.json'), { ...record, finalPatchSha256: sha('other') });
  assert.ok(failing(verify(identity)).includes('EXECUTION_ARTIFACTS'));

  const foreign = await freshClone();
  const summary = readJson(foreign.out('execution', 'execution-summary.json'));
  writeJson(foreign.out('execution', 'execution-summary.json'), { ...summary, meta: { ...summary.meta, runId: '999' } });
  assert.ok(failing(verify(foreign)).includes('EXECUTION_ARTIFACTS'), 'artifacts of a different run are refused');

  const missing = await freshClone();
  fs.rmSync(missing.out('execution', 'patch-identity.json'));
  assert.ok(failing(verify(missing)).includes('EXECUTION_ARTIFACTS'));
});

test('integrity: a failed verification blocks the stage - the reviewer is never started and the loop never starts - and no PR can follow', async () => {
  const proj = await freshClone();
  fs.appendFileSync(proj.out('manual', 'requirements.json'), ' ');
  const integrity = verifyIntegrity({ outRoot: proj.out(), repoRoot: proj.dir, runContext: loadRunContext(proj.dir) });
  assert.equal(integrity.overall, 'FAIL');
  fs.rmSync(proj.out('review'), { recursive: true, force: true });
  let started = false;
  const stage = await executeReviewStage({ runContext: loadRunContext(proj.dir), outRoot: proj.out(), integrity, runner: async () => { started = true; return { status: 'OK' }; } });
  assert.equal(started, false, 'unverified artifacts are never reviewed');
  assert.equal(stage.result.status, 'INTEGRITY_FAILED');
  assert.equal(stage.handoff.status, 'BLOCKED');
  assert.ok(!fs.existsSync(proj.out('review', 'review-result.json')));
  assert.equal(readJson(proj.out('review', 'integrity-verification.json')).overall, 'FAIL');
  const needs = needsFor(null);
  needs['review-agent'] = { result: 'failure', outputs: { status: 'INTEGRITY_FAILED' } };
  const decision = decidePublishing({ needs, outRoot: proj.out(), issueNumber: 7, runId: '4242', writablePaths: WRITABLE });
  assert.equal(decision.createPr, false);
  assert.ok(decision.reasons.some((r) => r.code === 'INTEGRITY_FAILED'), JSON.stringify(decision.reasons));
  assert.ok(require('../lib/status').resolveStatus('review-agent', { 'review-agent': { result: 'success', outputs: { status: 'INTEGRITY_FAILED' } } }) === 'BLOCKED');

  // The loop itself starts only from a verified state.
  const loopProj = await freshClone();
  fs.appendFileSync(loopProj.out('manual', 'requirements.json'), ' ');
  const { summary, calls } = await loopOn(loopProj, { corrections: [EDITS.addAssertion] });
  assert.equal(summary.finalOutcome, 'INTEGRITY_FAILED');
  assert.equal(summary.attemptsUsed, 0);
  assert.deepEqual([calls.correction, calls.review, calls.execute], [0, 0, 0]);
});

test('integrity: the trusted result, not the reviewer, decides ARTIFACT_INTEGRITY; a mismatch or a failure with APPROVED is invalid', async () => {
  const proj = await freshClone();
  const runContext = loadRunContext(proj.dir);
  const integrity = readJson(proj.out('integrity', 'integrity-verification.json'));
  const file = proj.out('review', 'review-result.json');
  const doc = reviewDoc(runContext.meta, 'CHANGES_REQUIRED', { findings: [FINDING_FIXABLE], integrity: 'FAIL' });
  writeJson(file, doc);
  const manualDir = proj.out('manual');
  const validate = (i = integrity) => validateReviewStage({ dir: proj.out('review'), manualDir, runContext, integrity: i }).errors;
  assert.match(validate().join(), /ARTIFACT_INTEGRITY is FAIL but the trusted integrity verification is PASS/);
  assert.equal(bindIntegrityToReview({ reviewFile: file, integrity }), true);
  assert.deepEqual(validate(), []);
  assert.equal(readJson(file).status, 'CHANGES_REQUIRED', 'binding never touches the verdict or the findings');
  const failedIntegrity = { ...integrity, overall: 'FAIL' };
  writeJson(file, reviewDoc(runContext.meta, 'APPROVED'));
  assert.match(validate(failedIntegrity).join(), /APPROVED although the trusted integrity verification failed/);
});

test('reviewer: read-only and shell-less - the review and correction policies grant no unrestricted Bash', () => {
  const review = stagePolicy('review');
  assert.deepEqual(review.allow.filter((t) => t.startsWith('Bash')).sort(), ['Bash(git diff --name-only)', 'Bash(git diff --stat)', 'Bash(git diff HEAD)', 'Bash(git diff)', 'Bash(git log:*)', 'Bash(git status:*)', 'Bash(node ai-qa/scripts/validate-artifacts.js:*)']);
  assert.ok(!review.allow.some((t) => /^(Edit|Write)\(\.\/(features|pages|step_definitions|utils|support|ai-qa\/)/.test(t)), 'the reviewer cannot change source or framework');
  assert.deepEqual(review.allow.filter((t) => /^(Edit|Write)/.test(t)).sort(), ['Edit(./ai-qa-out/review/**)', 'Write(./ai-qa-out/review/**)']);
  const limits = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'));
  const invocation = buildInvocation({ stage: 'review', limits, schema: undefined, settingsFile: 's.json' });
  const allowed = invocation.args[invocation.args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(!allowed.includes('Bash'));
  const denied = invocation.args[invocation.args.indexOf('--disallowedTools') + 1];
  for (const needle of ['Bash(curl:*)', 'Bash(env:*)', 'Edit(./support/**)', 'Edit(./ai-qa/**)', 'Read(./.env)']) assert.ok(denied.includes(needle), needle);
  // The correction session (existing stage, same limits) may edit only the four automation directories and the dry-run, never `ai-qa/`.
  const correction = stagePolicy('correction');
  assert.ok(correction.allow.includes('Edit(./pages/**)') && !correction.allow.some((t) => t.includes('support') || /Edit\(\.\/ai-qa\//.test(t)));
  assert.ok(!correction.allow.includes('Bash'));
  assert.deepEqual(limits.stages.correction, { agent: 'automation-generation-agent', maxTurns: 30, maxBudgetUsd: 2.5, timeoutMinutes: 15, settings: 'automation' }, 'the existing correction limits are reused');
  assert.equal(limits.maxReviewCorrectionAttempts, 2);
});

// =================================================================================================================
// 4. IDENTITY AND PUBLISHING GATES
// =================================================================================================================
test('final patch identity: the executed, reviewed and published patch must be one sha256; any divergence blocks the PR', async () => {
  const good = await freshClone();
  assert.equal(decide(good, null).gates.find((g) => g.id === 'identity').result, 'PASS');

  const tampered = await freshClone();
  fs.appendFileSync(tampered.out('execution', 'final.patch'), '\n');
  const d1 = decide(tampered, null);
  assert.equal(d1.createPr, false);
  assert.ok(d1.reasons.some((r) => r.code === 'PATCH_IDENTITY_MISMATCH'), JSON.stringify(d1.reasons));

  const reviewed = await freshClone();
  const integrity = readJson(reviewed.out('review', 'integrity-verification.json'));
  writeJson(reviewed.out('review', 'integrity-verification.json'), { ...integrity, identity: { ...integrity.identity, finalPatchSha256: sha('another patch') } });
  const d2 = decide(reviewed, null);
  assert.equal(d2.createPr, false);
  assert.match(JSON.stringify(d2.gates.find((g) => g.id === 'identity')), /reviewed patch differs/);

  const noIdentity = await freshClone();
  fs.rmSync(noIdentity.out('execution', 'patch-identity.json'));
  assert.equal(decide(noIdentity, null).createPr, false);

  // After the loop the summary's three hashes must all be the final patch.
  const proj = await freshClone();
  await loopOn(proj, { corrections: [EDITS.addAssertion], reviews: [{ status: 'APPROVED' }] });
  assert.equal(decide(proj, 'APPROVED').createPr, true);
  const summaryFile = proj.out('review-loop', 'review-loop-summary.json');
  const summary = readJson(summaryFile);
  writeJson(summaryFile, { ...summary, reviewedPatchSha256: sha('stale') });
  const d3 = decide(proj, 'APPROVED');
  assert.equal(d3.createPr, false);
  assert.ok(d3.reasons.some((r) => r.code === 'PATCH_IDENTITY_MISMATCH'));
  writeJson(summaryFile, summary);

  // The publisher re-checks the hash of the file it is about to commit against the one the decision evaluated.
  const decision = decide(proj, 'APPROVED');
  assert.equal(decision.createPr, true, JSON.stringify(decision.reasons));
  assert.equal(planPublish({ decision, issueNumber: 7, runId: '4242', outRoot: proj.out(), writablePaths: WRITABLE }).create, true);
  const finalPatchFile = proj.out('execution', 'final.patch');
  const approvedPatch = readText(finalPatchFile);
  fs.appendFileSync(finalPatchFile, '\n'); // changed after review and after the decision
  const plan = planPublish({ decision, issueNumber: 7, runId: '4242', outRoot: proj.out(), writablePaths: WRITABLE });
  assert.equal(plan.create, false);
  assert.match(plan.reasons.join(), /changed after the eligibility decision|patch rejected|does not match/);
  assert.equal(decide(proj, 'APPROVED').createPr, false, 'and a new decision refuses it as well');
  fs.writeFileSync(finalPatchFile, approvedPatch);
});

test('publishing: a loop that did not run to a verified approval never delivers - failed job, missing summary, wrong run or an unfinished loop', async () => {
  const proj = await freshClone();
  const approved = await loopOn(proj, { corrections: [EDITS.addAssertion], reviews: [{ status: 'APPROVED' }] });
  assert.equal(approved.summary.finalOutcome, 'APPROVED');
  const needs = needsFor('APPROVED');
  const decide2 = (n) => decidePublishing({ needs: n, outRoot: proj.out(), issueNumber: 7, runId: '4242', writablePaths: WRITABLE });
  assert.equal(decide2(needs).createPr, true);
  const failedJob = { ...needs, 'review-correction': { result: 'failure', outputs: {} } };
  assert.ok(decide2(failedJob).reasons.some((r) => r.code === 'REVIEW_CORRECTION_FAILED'));
  const file = proj.out('review-loop', 'review-loop-summary.json');
  const summary = readJson(file);
  writeJson(file, { ...summary, meta: { ...summary.meta, runId: '1' } });
  assert.equal(decide2(needs).createPr, false, 'a summary from another run');
  fs.rmSync(file);
  assert.ok(decide2(needs).reasons.some((r) => r.code === 'REVIEW_CORRECTION_FAILED'), 'a missing summary');
  writeJson(file, { ...summary, finalOutcome: 'STOPPED', finalVerdict: 'CHANGES_REQUIRED' });
  assert.ok(decide2(needs).reasons.some((r) => r.code === 'REVIEW_CORRECTION_EXHAUSTED'));
});

// =================================================================================================================
// 5. END TO END: exhausted loop through the real scripts and the real Cucumber
// =================================================================================================================
test('e2e: two real correction attempts that do not satisfy the reviewer end UNRESOLVED; the comment lists the findings and no PR is created', { timeout: 900000 }, async () => {
  await snapshotReady;
  const proj = cloneProject(snapshot.dir);
  const app = await startLoginApp();
  const env = pipelineEnv({ dir: proj.dir }, app, 'loop-exhausted');
  const sh = (script, args, extra = {}) => run({ dir: proj.dir }, script, args, { ...env, ...extra });
  try {
    const h = withHandover(env, []);
    const loop = await run({ dir: proj.dir }, 'ai-qa/scripts/review-correct-loop.js', h.args, h.env, h.input);
    assert.equal(loop.status, 0, loop.out);
    assert.match(loop.out, /review loop: UNRESOLVED; final verdict CHANGES_REQUIRED; attempts 2\/2/);
    const summary = readJson(proj.out('review-loop', 'review-loop-summary.json'));
    assert.deepEqual(summary.attempts.map((a) => [a.outcome, a.execution && a.execution.finalStatus]), [['CHANGES_REQUIRED', 'PASSED'], ['CHANGES_REQUIRED', 'PASSED']]);
    assert.equal(readText(proj.out('fake-claude-invocations.log')).split('\n').filter((l) => /review-correction/.test(l)).length, 2);
    const publish = await sh('ai-qa/scripts/publish.js', ['--issue', '7', '--run-id', '4242', '--repository', 'acme/onezae', '--base', POC, '--dry-run'], { AI_QA_NEEDS_JSON: JSON.stringify(needsFor('UNRESOLVED')), GITHUB_REF_NAME: POC, GITHUB_REF_TYPE: 'branch', GITHUB_SHA: proj.git('rev-parse', 'HEAD').trim() });
    assert.equal(publish.status, 0, publish.out);
    const decision = readJson(proj.out('publishing', 'publishing-decision.json'));
    assert.deepEqual([decision.decision, decision.createPr, decision.pullRequest.created], ['COMMENT_ONLY', false, false]);
    assert.equal(decision.primaryReason.code, 'REVIEW_CORRECTION_EXHAUSTED');
    assert.match(publish.out, /Unresolved findings \(no pull request was created\)/);
    assert.match(publish.out, /NOT DELIVERED/);
  } finally {
    await app.close();
  }
});
