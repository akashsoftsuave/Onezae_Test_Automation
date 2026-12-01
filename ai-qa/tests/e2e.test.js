'use strict';

/**
 * End-to-end verification of the pipeline around the agents, run in an isolated temp copy of the
 * repository with the REAL scripts, the REAL Cucumber suite and a local stand-in for the QA app.
 * The Claude sessions are replaced by a scripted fake (ai-qa/tests/fixtures/fake-claude.js): this
 * proves the plumbing (gating, validation, patching, scoped execution, correction, review, publish
 * planning) — NOT model behaviour, which can only be verified in CI with real credentials.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { makeTempProject } = require('./fixtures/temp-project');
const { startLoginApp, VALID } = require('./fixtures/login-app');
const { REPO_ROOT } = require('../lib/util');

const POC_BODY = path.join(REPO_ROOT, 'ai-qa', 'poc', 'login-poc-issue-body.md');
const readJ = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function run(proj, script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(proj.dir, script), ...args], { cwd: proj.dir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

async function pipeline(scenario, { beforeExecution, app: appOptions, manualOnly = false } = {}) {
  const proj = makeTempProject();
  const app = await startLoginApp(appOptions);
  const env = {
    ...process.env,
    GITHUB_ACTIONS: 'true', CI: 'true', RUNNER_TEMP: fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'aiqa-rt-')),
    AI_QA_CLAUDE_BIN: path.join(proj.dir, 'ai-qa', 'tests', 'fixtures', 'fake-claude.js'), AI_QA_FAKE_SCENARIO: scenario,
    ANTHROPIC_API_KEY: 'sk-ant-fake-e2e-key-zzzzzz', ANTHROPIC_AUTH_TOKEN: 'local-gateway-token-must-not-leak',
    QA_BASE_URL: app.origin, BASE_URL: app.origin, QA_ADMIN_EMAIL: VALID.email, QA_ADMIN_PASSWORD: VALID.password, ADMIN_LANDING_PATH: '/dashboard',
    HEADLESS: 'true', AI_QA_ALLOWED_HOST_PATTERNS: 'qa.example.test', AI_QA_ALLOW_INSECURE_LOCALHOST: 'true', SCREENSHOT_PATH: path.join(proj.dir, 'screenshots'), VIDEO_PATH: path.join(proj.dir, 'videos'),
    GITHUB_RUN_ID: '4242', AI_QA_FAKE_LEAK_VALUE: VALID.password
  };
  const steps = {};
  const sh = async (name, script, args, extraEnv = {}) => { steps[name] = await run(proj, script, args, { ...env, ...extraEnv }); return steps[name]; };
  // What GitHub Actions hands the publish job as `needs`, derived from what the steps above really did.
  const needsJson = () => {
    const job = (ran, success, outputs = {}) => (!ran ? { result: 'skipped', outputs: {} } : { result: success ? 'success' : 'failure', outputs });
    const passed = (name) => Boolean(steps[name]) && steps[name].status === 0;
    const summaryFile = path.join(proj.dir, 'ai-qa-out', 'execution', 'execution-summary.json');
    const finalStatus = fs.existsSync(summaryFile) ? readJ(summaryFile).finalStatus : '';
    return {
      'validate-issue': job(true, true, { authorized: 'true', valid: 'true', status: 'ACCEPTED' }),
      'environment-preflight': job(true, true, { ok: 'true' }),
      'claude-connectivity': job(true, true, { ok: 'true', status: 'PASS' }),
      'browser-connectivity': job(true, true, { ok: 'true' }),
      'manual-testing-agent': job(Boolean(steps.manual), passed('manual'), { status: passed('manual') ? 'OK' : 'INVALID' }),
      'validate-manual-artifacts': job(Boolean(steps.validateManual), passed('validateManual'), { valid: String(passed('validateManual')) }),
      'automation-generation-agent': job(Boolean(steps.validateAutomation), passed('validateAutomation'), { valid: String(passed('validateAutomation')) }),
      'automation-execution': job(Boolean(steps.execute), passed('execute'), { status: finalStatus }),
      'review-agent': job(Boolean(steps.validateReview), passed('validateReview'))
    };
  };
  try {
    await sh('parse', 'ai-qa/scripts/parse-issue.js', ['--body-file', POC_BODY, '--number', '7', '--author', 'octocat', '--repository', 'acme/onezae', '--run-id', '4242', '--sha', proj.sha, '--skip-github']);
    await sh('manual', 'ai-qa/scripts/run-stage.js', ['--stage', 'manual', '--browser-mode', 'controlled-adapter']);
    await sh('sanitizeManual', 'ai-qa/scripts/sanitize-dir.js', ['--dir', 'ai-qa-out/manual']);
    await sh('validateManual', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'manual', '--finalize']);
    if (steps.validateManual.status === 0 && !manualOnly) {
      await sh('automation', 'ai-qa/scripts/run-stage.js', ['--stage', 'automation']);
      await sh('validateAutomation', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'automation']);
      const patch = path.join(proj.dir, 'ai-qa-out', 'automation', 'automation.patch');
      if (fs.existsSync(patch) && fs.statSync(patch).size > 0) {
        await sh('patchVerify', 'ai-qa/scripts/patch-cli.js', ['verify', '--patch', patch]);
        proj.git('checkout', '--', '.'); // the workflow applies the verified patch on a clean checkout
        proj.git('apply', patch);
      } else {
        proj.git('checkout', '--', '.');
      }
      if (beforeExecution) beforeExecution(proj);
      await sh('execute', 'ai-qa/scripts/run-scoped-tests.js', []);
      await sh('review', 'ai-qa/scripts/run-stage.js', ['--stage', 'review']);
      await sh('validateReview', 'ai-qa/scripts/validate-artifacts.js', ['--stage', 'review']);
    }
    await sh('publish', 'ai-qa/scripts/publish.js', ['--issue', '7', '--run-id', '4242', '--repository', 'acme/onezae', '--base', 'main', '--dry-run'], { AI_QA_NEEDS_JSON: JSON.stringify(needsJson()) });
  } finally {
    await app.close();
  }
  return { proj, steps, out: (...p) => path.join(proj.dir, 'ai-qa-out', ...p) };
}

test('e2e happy path: existing Login coverage is mapped (no duplicates), scoped run passes, review approves', { timeout: 600000 }, async () => {
  const r = await pipeline('happy');
  for (const name of ['parse', 'manual', 'validateManual', 'automation', 'validateAutomation', 'execute', 'review', 'validateReview', 'publish']) {
    assert.equal(r.steps[name].status, name === 'manual' || name === 'automation' || name === 'review' ? 0 : 0, `${name}\n${r.steps[name]?.out}`);
  }
  // Manual stage: validated, reports rendered, manifest passed, pipeline-written handoff.
  const manifest = readJ(r.out('manual', 'artifact-manifest.json'));
  assert.equal(manifest.validation.passed, true);
  assert.deepEqual(manifest.meta, { schemaVersion: '1.0.0', issueNumber: 7, runId: '4242', commitSha: r.proj.sha, targetModule: 'Login', environment: 'QA' });
  for (const f of ['requirement-analysis.md', 'manual-test-cases.md', 'defect-report.md', 'agent-handoff.json']) assert.ok(fs.existsSync(r.out('manual', f)), f);
  assert.equal(readJ(r.out('manual', 'agent-handoff.json')).fromAgent, 'manual-testing-agent');
  // The fake agent's own `meta` was ignored: the pipeline stamped the real one.
  assert.equal(readJ(r.out('manual', 'requirements.json')).meta.runId, '4242');

  // Automation: mapping only, nothing generated.
  const automation = readJ(r.out('automation', 'automation-result.json'));
  assert.equal(automation.decision, 'NO_CHANGES_EXISTING_COVERAGE');
  assert.equal(fs.statSync(r.out('automation', 'automation.patch')).size, 0, 'no duplicate scripts');

  // Execution: ONLY the five mapped scenarios ran, through the existing runner and report generator.
  const summary = readJ(r.out('execution', 'execution-summary.json'));
  assert.equal(summary.finalStatus, 'PASSED', r.steps.execute.out);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.attempts[0].totals.scenarios, 5);
  assert.ok(!summary.attempts[0].command.includes('LOGIN-006'), 'the session-refresh scenario is outside the POC scope');
  assert.ok(fs.existsSync(r.out('execution', 'attempt-0', 'cucumber-report.json')) && fs.existsSync(r.out('execution', 'attempt-0', 'html-report', 'index.html')));
  assert.ok(!fs.existsSync(r.out('execution', 'final.patch')) || fs.statSync(r.out('execution', 'final.patch')).size === 0);

  // Review + publish planning.
  assert.equal(readJ(r.out('review', 'review-result.json')).status, 'APPROVED');
  const comment = r.steps.publish.out;
  assert.match(comment, /AI QA workflow — run \[4242\]/);
  assert.match(comment, /PASS 5 · FAIL 0/);
  assert.match(comment, /Decision: \*\*NO_CHANGES_EXISTING_COVERAGE\*\*/);
  assert.match(comment, /Result: \*\*PASSED\*\*/);
  assert.match(comment, /Status: \*\*APPROVED\*\*/);
  // Existing coverage is sufficient: the publishing decision is COMMENT_ONLY / NOT_REQUIRED - no branch, commit, push or PR,
  // and no QA report is copied into the repository (regression: run 46619169750 / PR #6).
  assert.match(comment, /Decision: \*\*COMMENT_ONLY/);
  assert.match(comment, /Pull request status: \*\*NOT_REQUIRED\*\*/);
  assert.match(comment, /Draft pull request: none — not required/);
  const decision = readJ(r.out('publishing', 'publishing-decision.json'));
  assert.deepEqual([decision.decision, decision.prStatus, decision.createPr, decision.pullRequest.created], ['COMMENT_ONLY', 'NOT_REQUIRED', false, false]);
  assert.ok(!fs.existsSync(path.join(r.proj.dir, 'docs', 'ai-qa', 'runs')), 'QA reports are never copied into the repository');

  // Credential hygiene: the fake `claude` binary logs nothing sensitive, and no secret reached any artifact.
  for (const file of fs.readdirSync(path.join(r.proj.dir, 'ai-qa-out'), { recursive: true })) {
    const full = path.join(r.proj.dir, 'ai-qa-out', file);
    if (fs.statSync(full).isFile() && /\.(json|md|txt|log|jsonl|patch)$/.test(full)) {
      const text = fs.readFileSync(full, 'utf8');
      assert.ok(!text.includes(VALID.password) && !text.includes('sk-ant-fake-e2e-key') && !text.includes('local-gateway-token'), `${file} is free of secrets`);
    }
  }
});

test('e2e: fabricated browser evidence is caught, downstream agents never run and the comment withholds the content', { timeout: 300000 }, async () => {
  const r = await pipeline('fabricate');
  assert.equal(r.steps.validateManual.status, 1);
  assert.match(r.steps.validateManual.out, /OBS-003 cites audit sequence 999, which was never recorded/);
  assert.equal(r.steps.automation, undefined, 'the automation agent is never invoked');
  assert.equal(readJ(r.out('manual', 'artifact-manifest.json')).validation.passed, false);
  assert.ok(!fs.existsSync(r.out('manual', 'manual-test-cases.md')), 'reports are not generated from invalid artifacts');
  assert.match(r.steps.publish.out, /failed validation/);
  assert.ok(!/MTC-LOGIN-001/.test(r.steps.publish.out), 'unvalidated content is withheld');
});

test('e2e: extending coverage yields a verified patch that is executed, scoped and exported', { timeout: 600000 }, async () => {
  const r = await pipeline('extend');
  assert.equal(r.steps.execute.status, 0, r.steps.execute.out);
  assert.equal(r.steps.patchVerify.status, 0, r.steps.patchVerify.out);
  const patch = fs.readFileSync(r.out('automation', 'automation.patch'), 'utf8');
  assert.match(patch, /diff --git a\/features\/AdminLogin.feature/);
  assert.match(patch, /@LOGIN-099/);
  const summary = readJ(r.out('execution', 'execution-summary.json'));
  assert.equal(summary.finalStatus, 'PASSED', r.steps.execute.out);
  assert.equal(summary.attempts[0].totals.scenarios, 6, 'five mapped scenarios + the one added');
  assert.match(fs.readFileSync(r.out('execution', 'final.patch'), 'utf8'), /@LOGIN-099/);
  assert.match(r.steps.publish.out, /Generated or modified scripts/);
  // New automation that passed every gate: COMMENT_AND_DRAFT_PR for exactly the patched automation files.
  const decision = readJ(r.out('publishing', 'publishing-decision.json'));
  assert.deepEqual([decision.decision, decision.prStatus], ['COMMENT_AND_DRAFT_PR', 'ELIGIBLE'], r.steps.publish.out);
  assert.ok(decision.patch.files.includes('features/AdminLogin.feature'));
  assert.ok(decision.patch.files.every((f) => /^(features|pages|step_definitions|utils)\//.test(f)), 'only automation source is ever committed');
});

test('e2e: a genuine automation defect gets one bounded correction session without QA credentials and the failure stays on record', { timeout: 600000 }, async () => {
  const r = await pipeline('broken');
  assert.equal(r.steps.execute.status, 0, r.steps.execute.out);
  const summary = readJ(r.out('execution', 'execution-summary.json'));
  assert.equal(summary.attempts.length, 2, 'run, correction, rerun');
  assert.equal(summary.corrections.used, 1);
  assert.equal(summary.attempts[0].failures.length, 1);
  assert.equal(summary.attempts[0].failures[0].classification, 'AUTOMATION_CODE_DEFECT');
  assert.match(summary.attempts[0].failures[0].message, /Undefined/);
  assert.equal(summary.attempts[1].failures.length, 0);
  assert.equal(summary.finalStatus, 'PASSED');
  assert.match(fs.readFileSync(r.out('fake-claude-invocations.log'), 'utf8'), /automation-generation-agent correction/);
  assert.ok(fs.existsSync(r.out('execution', 'failure-analysis-1.json')));
  assert.ok(!/QA_ADMIN_PASSWORD|Synthetic-Passw0rd/.test(fs.readFileSync(r.out('execution', 'failure-analysis-1.json'), 'utf8')));
  assert.ok(!fs.readFileSync(r.out('execution', 'final.patch'), 'utf8').includes('nobody implemented'), 'the final patch carries the corrected scenario');
});

test('e2e: a real application defect keeps its failing assertion, is classified as an application defect and is never "fixed" by the loop', { timeout: 600000 }, async () => {
  // The manual stage recorded a FAIL for the unregistered-identifier scenario, and the (defective) application
  // really shows no failure feedback, so the automated assertion must fail and stay failed.
  const r = await pipeline('appdefect-manual', { app: { noFailureMessage: true } });
  assert.equal(r.steps.execute.status, 0, r.steps.execute.out);
  const summary = readJ(r.out('execution', 'execution-summary.json'));
  assert.equal(summary.finalStatus, 'FAILED');
  assert.equal(summary.corrections.used, 0, 'no correction session for an application defect');
  assert.equal(summary.attempts.length, 1);
  const failing = summary.attempts[0].failures;
  assert.ok(failing.length >= 1 && failing.every((f) => f.classification === 'APPLICATION_DEFECT'), JSON.stringify(failing));
  assert.ok(failing.some((f) => f.tags.includes('@LOGIN-005') && f.confidence === 'high'), 'corroborated by the manual FAIL');
  const invoked = fs.readFileSync(r.out('fake-claude-invocations.log'), 'utf8').split(/\r?\n/).filter(Boolean);
  assert.ok(invoked.every((entry) => !/correction/.test(entry)), 'no correction session was started');
  assert.match(r.steps.publish.out, /Result: \*\*FAILED\*\*/);
  assert.match(r.steps.publish.out, /DEF-001/, 'the defect is reported');
  assert.match(r.steps.publish.out, /APPLICATION_DEFECT/);
  assert.equal(readJ(r.out('publishing', 'publishing-decision.json')).createPr, false, 'an application defect is reported on the issue; it never becomes a pull request');
});

// ---------------------------------------------------------------------------------------------------------------
// Manual-artifact quality gate, end to end: real run-stage.js -> quarantine -> validator, scripted fake `claude`.
// ---------------------------------------------------------------------------------------------------------------
const invocations = (r) => fs.readFileSync(r.out('fake-claude-invocations.log'), 'utf8').split('\n').filter(Boolean);
const corrections = (r) => invocations(r).filter((l) => /manual-correction/.test(l)).length;

test('e2e gate: a leaking manual agent is corrected once (flagged field only), evidence is preserved and validation then passes', { timeout: 300000 }, async () => {
  const r = await pipeline('leak-manual', { manualOnly: true });
  assert.equal(r.steps.manual.status, 0, r.steps.manual.out);
  assert.match(r.steps.manual.out, /artifact gate: PASSED; correction attempts 1\/2 \(artifacts corrected\)/);
  assert.equal(corrections(r), 1);
  const gate = readJ(r.out('manual', 'artifact-gate.json'));
  assert.equal(gate.status, 'PASSED');
  assert.equal(gate.initial.byCategory['sensitive-content'], 1, 'the original finding stays on record');
  assert.deepEqual(gate.attempts[0].changedPaths, { 'requirements.json': ['$.requirements[0].description'] });
  assert.ok(!JSON.stringify(gate).includes('real.person'), 'no sensitive value in the audit history');
  const requirements = fs.readFileSync(r.out('manual', 'requirements.json'), 'utf8');
  assert.ok(!requirements.includes('real.person@company.in'), 'the leak never reaches the uploaded artifact');
  assert.equal(readJ(r.out('manual', 'sanitization-report.json')).redactedFiles.length, 0, 'the quarantine had nothing left to redact');
  assert.equal(r.steps.validateManual.status, 0, r.steps.validateManual.out);
  assert.equal(readJ(r.out('manual', 'artifact-manifest.json')).validation.passed, true);
  assert.equal(r.steps.automation, undefined, 'manualOnly: later stages were not requested');
  assert.equal(readJ(r.out('manual', 'manual-execution-results.json')).executions.filter((e) => e.status === 'FAIL').length, 1, 'the legitimate FAIL is preserved');
});

test('e2e gate: a correction that touches evidence or outcomes is rejected, the stage is INVALID and downstream agents never run', { timeout: 300000 }, async () => {
  const r = await pipeline('leak-bad-fix');
  assert.equal(r.steps.manual.status, 3, 'run-stage reports the stage as not OK');
  assert.match(r.steps.manual.out, /artifact gate: INVALID/);
  const gate = readJ(r.out('manual', 'artifact-gate.json'));
  assert.equal(gate.status, 'INVALID');
  assert.equal(gate.attempts[0].outcome, 'REJECTED');
  assert.ok(gate.attempts[0].rejectedBecause.some((x) => /executions: protected fields/.test(x)));
  assert.equal(readJ(r.out('manual', 'stage-run.json')).status, 'INVALID');
  assert.equal(readJ(r.out('manual', 'agent-handoff.json')).status, 'BLOCKED');
  // The original outcome was restored, the quarantine still redacts the leak, and the hard gate fails.
  assert.equal(readJ(r.out('manual', 'manual-execution-results.json')).executions.filter((e) => e.status === 'FAIL').length, 1);
  assert.ok(!fs.readFileSync(r.out('manual', 'requirements.json'), 'utf8').includes('real.person@company.in'));
  assert.equal(r.steps.validateManual.status, 1);
  assert.match(r.steps.validateManual.out, /requirements\.json: required redaction before upload .*email at \$\.requirements\[0\]\.description/);
  assert.equal(readJ(r.out('manual', 'artifact-manifest.json')).validation.passed, false);
  assert.equal(r.steps.automation, undefined, 'the automation agent is never invoked');
  assert.ok(!/MTC-LOGIN-001/.test(r.steps.publish.out), 'unvalidated content is withheld from the comment');
});

test('e2e gate: corrections stop at the configured limit and a leak that is never fixed stays INVALID', { timeout: 300000 }, async () => {
  const r = await pipeline('leak-no-fix', { manualOnly: true });
  assert.equal(corrections(r), 2, 'exactly maxArtifactCorrectionAttempts sessions');
  const gate = readJ(r.out('manual', 'artifact-gate.json'));
  assert.deepEqual([gate.status, gate.attemptsUsed, gate.maxAttempts], ['INVALID', 2, 2]);
  assert.equal(r.steps.manual.status, 3);
  assert.equal(r.steps.validateManual.status, 1);
});

test('e2e gate: a leaked CREDENTIAL is quarantined at once: no correction session, stage INVALID, nothing sensitive uploaded', { timeout: 300000 }, async () => {
  const r = await pipeline('leak-credential');
  assert.equal(corrections(r), 0);
  const gate = readJ(r.out('manual', 'artifact-gate.json'));
  assert.equal(gate.status, 'INVALID');
  assert.match(gate.stopReason, /credential-class secret detected: quarantined/);
  assert.equal(gate.errors[0].detection, 'configured-secret');
  assert.equal(r.steps.validateManual.status, 1);
  assert.equal(r.steps.automation, undefined);
  for (const file of fs.readdirSync(path.join(r.proj.dir, 'ai-qa-out'), { recursive: true })) {
    const full = path.join(r.proj.dir, 'ai-qa-out', file);
    if (fs.statSync(full).isFile() && /\.(json|md|txt|log|jsonl|patch)$/.test(full)) assert.ok(!fs.readFileSync(full, 'utf8').includes(VALID.password), `${file} is free of the password`);
  }
});

test('e2e gate: the happy path records a PASSED gate with zero corrections', { timeout: 300000 }, async () => {
  const r = await pipeline('happy', { manualOnly: true });
  assert.match(r.steps.manual.out, /artifact gate: PASSED; correction attempts 0\/2/);
  assert.equal(readJ(r.out('manual', 'artifact-gate.json')).attemptsUsed, 0);
  assert.equal(corrections(r), 0);
});
