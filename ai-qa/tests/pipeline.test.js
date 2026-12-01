'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { validateManualStage } = require('../lib/cross-validate');
const { validateAutomationStage, validateReviewStage } = require('../lib/stage-validate');
const { classifyFailure, summarizeCucumberReport, buildTagIndex } = require('../lib/classify');
const { buildCucumberArgs, executeWithCorrections } = require('../lib/scoped-run');
const { runEnvironmentPreflight } = require('../lib/preflight');
const { collectPatch, verifyPatch } = require('../lib/patch-tools');
const { renderComment } = require('../lib/comment');
const { planPublish, executePublish, upsertComment } = require('../lib/publish');
const { generateManualReports } = require('../lib/reports');
const { buildSample, META } = require('./fixtures/sample-manual');
const { installAppBaseline } = require('./fixtures/temp-project');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-pipe-'));
const readJ = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const writeJ = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
const manual = (mutate, options = {}) => {
  const dir = buildSample(tmp());
  if (mutate) mutate(dir);
  return validateManualStage({ dir, runContext: { meta: META }, maxScenarios: 5, ...options });
};
const mutateJson = (name, fn) => (dir) => { const v = readJ(dir, name); fn(v); writeJ(dir, name, v); };
const has = (result, pattern) => result.errors.some((e) => pattern.test(e));

// ---------------------------------------------------------------- manual artifact validation
test('manual validation: the sample set is valid', () => {
  const r = manual();
  assert.deepEqual(r.errors, []);
  assert.equal(r.auditCalls, 15);
});

test('manual validation: PASS without evidence is rejected (no execution evidence, no PASS)', () => {
  const r = manual(mutateJson('manual-execution-results.json', (v) => { v.executions[0].evidence = []; }));
  assert.ok(has(r, /MTC-LOGIN-001: PASS requires browser observation evidence/));
});

test('manual validation: fabricated or mismatched audit references are rejected', () => {
  const fabricated = manual(mutateJson('browser-observations.json', (v) => { v.observations[2].auditSeq = 999; }));
  assert.ok(has(fabricated, /cites audit sequence 999, which was never recorded/));
  const wrongTool = manual(mutateJson('browser-observations.json', (v) => { v.observations[2].tool = 'browser_take_screenshot'; }));
  assert.ok(has(wrongTool, /claims tool browser_take_screenshot but audit sequence/));
  const noAudit = manual((dir) => fs.rmSync(path.join(dir, 'audit'), { recursive: true }));
  assert.ok(has(noAudit, /audit\/browser-audit.jsonl is missing/));
});

test('manual validation: a failed browser call cannot back an observation', () => {
  const r = manual((dir) => {
    const file = path.join(dir, 'audit', 'browser-audit.jsonl');
    fs.appendFileSync(file, `${JSON.stringify({ seq: 3, event: 'result', tool: 'browser_snapshot', ok: false })}\n`);
  });
  assert.ok(has(r, /OBS-003 cites audit sequence 3, which failed/));
});

test('manual validation: evidence must show visible state, not just actions', () => {
  const r = manual(mutateJson('manual-execution-results.json', (v) => { v.executions[0].evidence = [{ type: 'observation', observationIds: ['OBS-001', 'OBS-002'] }]; }));
  assert.ok(has(r, /requires an observation of visible state/));
});

test('manual validation: status semantics are enforced', () => {
  const blocked = manual(mutateJson('manual-execution-results.json', (v) => { Object.assign(v.executions[1], { status: 'BLOCKED', evidence: [], steps: [] }); v.summary = { total: 5, pass: 3, fail: 1, blocked: 1, notExecuted: 0 }; }));
  assert.ok(has(blocked, /BLOCKED requires blockedReason/));
  const failNoDefect = manual(mutateJson('manual-execution-results.json', (v) => { v.executions[4].defectIds = []; }));
  assert.ok(has(failNoDefect, /FAIL requires at least one defect/));
  const missing = manual(mutateJson('manual-execution-results.json', (v) => { v.executions.pop(); v.summary = { total: 4, pass: 4, fail: 0, blocked: 0, notExecuted: 0 }; }));
  assert.ok(has(missing, /MTC-LOGIN-005 has no execution record/));
  const counts = manual(mutateJson('manual-execution-results.json', (v) => { v.summary.pass = 5; }));
  assert.ok(has(counts, /summary counts do not match/));
  const passFailStep = manual(mutateJson('manual-execution-results.json', (v) => { v.executions[0].steps[1].status = 'FAIL'; }));
  assert.ok(has(passFailStep, /PASS execution contains non-PASS steps/));
});

test('manual validation: traceability, requirement coverage and scope', () => {
  const matrix = manual(mutateJson('traceability-matrix.json', (v) => { v.rows[0].manualStatus = 'FAIL'; }));
  assert.ok(has(matrix, /status FAIL differs from execution PASS/));
  const dropped = manual(mutateJson('traceability-matrix.json', (v) => { v.rows.pop(); }));
  assert.ok(has(dropped, /matrix is missing REQ-LOGIN-005\|MTC-LOGIN-005/));
  const automationNotPending = manual(mutateJson('traceability-matrix.json', (v) => { v.rows[0].automation = { status: 'COVERED' }; }));
  assert.ok(has(automationNotPending, /must leave automation as PENDING/));
  const uncovered = manual(mutateJson('manual-test-cases.json', (v) => { v.testCases[4].requirementIds = ['REQ-LOGIN-001']; }));
  assert.ok(has(uncovered, /REQ-LOGIN-005 has no test case/));
  assert.ok(has(manual(null, { maxScenarios: 3 }), /Scope exceeded: 5 test cases > limit 3/));
  assert.ok(has(manual(null, { maxBrowserActions: 10 }), /Browser action budget exceeded: 15 > 10/));
});

test('manual validation: defects must belong to FAIL cases and be listed on the execution', () => {
  const r = manual(mutateJson('defects.json', (v) => { v.defects[0].testCaseIds = ['MTC-LOGIN-001']; }));
  assert.ok(has(r, /DEF-001 is linked to MTC-LOGIN-001, which is PASS/));
});

test('manual validation: locators must be verified by an observation of visible state', () => {
  const r = manual(mutateJson('locator-catalog.json', (v) => { v.locators[0].verifiedByObservationId = 'OBS-001'; }));
  assert.ok(has(r, /LOC-001 is "verified" by OBS-001/));
  const css = manual(mutateJson('locator-catalog.json', (v) => { v.locators[0].strategy = 'css'; }));
  assert.ok(css.warnings.some((w) => /data-testid/.test(w)));
});

test('manual validation: meta must match the run context', () => {
  const r = manual(mutateJson('requirements.json', (v) => { v.meta.runId = '999'; }));
  assert.ok(has(r, /requirements.json: meta does not match the run context/));
});

test('manual validation: secrets, PII and forbidden artifacts are rejected', () => {
  const secret = 'Sup3rS3cret!';
  const leak = manual((dir) => fs.writeFileSync(path.join(dir, 'snapshots', 'leak.txt'), `password: ${secret}\nreal.user@company.in\nAuthorization: Bearer abcdefghijklmnop1234`), { secretValues: [secret] });
  assert.ok(has(leak, /snapshots\/leak.txt: sensitive content detected \(configured-secret\)/));
  assert.ok(has(leak, /\(email\)/) && has(leak, /\(auth-header\)/));
  const forbidden = manual((dir) => {
    fs.writeFileSync(path.join(dir, 'trace.zip'), 'x');
    fs.writeFileSync(path.join(dir, 'storage-state.json'), '{}');
    fs.writeFileSync(path.join(dir, 'screenshots', 'bad.png'), 'not a png');
  });
  assert.ok(has(forbidden, /trace.zip: \.zip artifacts are not permitted/));
  assert.ok(has(forbidden, /authentication state files are not permitted/));
  assert.ok(has(forbidden, /bad.png is not a valid PNG/));
});

test('reports: markdown is rendered deterministically from the validated JSON', () => {
  const dir = buildSample(tmp());
  const { data } = validateManualStage({ dir, runContext: { meta: META } });
  const files = generateManualReports({ dir, data });
  assert.deepEqual(files, ['requirement-analysis.md', 'manual-test-cases.md', 'defect-report.md']);
  assert.match(fs.readFileSync(path.join(dir, 'manual-test-cases.md'), 'utf8'), /MTC-LOGIN-005[\s\S]*Status: \*\*FAIL\*\*/);
  assert.match(fs.readFileSync(path.join(dir, 'defect-report.md'), 'utf8'), /DEF-001/);
});

// ---------------------------------------------------------------- automation / review validation
function automationFixture(mutate) {
  const manualDir = buildSample(tmp());
  const dir = tmp();
  const cov = [1, 2, 3, 4, 5].map((n) => ({ testCaseId: `MTC-LOGIN-00${n}`, requirementIds: [`REQ-LOGIN-00${n}`], status: 'COVERED', featureFile: 'features/AdminLogin.feature', scenarioName: ['Display the required login controls', 'Reject blank credentials with visible validation', 'Authenticate with a valid QA email and password', 'Reject a known QA email or username with an incorrect password', 'Reject an unregistered synthetic identifier'][n - 1], tags: [`@LOGIN-00${n}`], rationale: 'Existing scenario asserts the behaviour.' }));
  const result = { meta: META, decision: 'NO_CHANGES_EXISTING_COVERAGE', coverage: cov, filesChanged: [], executionTags: cov.map((c) => c.tags[0]), executionPaths: ['features/AdminLogin.feature'], duplicateFindings: [], preExistingViolations: [] };
  const matrix = { meta: META, stage: 'automation', rows: cov.map((c) => ({ requirementId: c.requirementIds[0], acceptanceCriterionIds: [`AC-LOGIN-00${c.testCaseId.slice(-1)}-1`], testCaseId: c.testCaseId, manualStatus: c.testCaseId.endsWith('5') ? 'FAIL' : 'PASS', defectIds: c.testCaseId.endsWith('5') ? ['DEF-001'] : [], automation: { status: 'COVERED', featureFile: c.featureFile, scenarioName: c.scenarioName, tags: c.tags } })) };
  const handoff = { meta: META, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', status: 'READY', summary: 's', outputs: ['automation-result.json'], openQuestions: [], blockers: [] };
  writeJ(dir, 'automation-result.json', result);
  writeJ(dir, 'traceability-matrix.json', matrix);
  writeJ(dir, 'agent-handoff.json', handoff);
  if (mutate) mutate(dir, { result, matrix });
  const moduleConfig = { featureFiles: ['features/AdminLogin.feature'] };
  // Hermetic: the mapping is checked against the synthetic baseline, not against whatever automation the checkout holds.
  const repoRoot = tmp();
  installAppBaseline(repoRoot);
  return validateAutomationStage({ dir, manualDir, repoRoot, runContext: { meta: META, moduleConfig, writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'] } });
}

test('automation validation: mapping to existing coverage (no duplicates) is valid against an existing baseline', () => {
  const r = automationFixture();
  assert.deepEqual(r.errors, []);
});

test('automation validation: rejects invented scenarios, missing decisions and inconsistent decisions', () => {
  const invented = automationFixture((dir, { result }) => { result.coverage[0].scenarioName = 'A scenario that does not exist'; writeJ(dir, 'automation-result.json', result); });
  assert.ok(has(invented, /scenario "A scenario that does not exist" not found/));
  const missing = automationFixture((dir, { result }) => { result.coverage.pop(); result.executionTags.pop(); writeJ(dir, 'automation-result.json', result); });
  assert.ok(has(missing, /no coverage decision for MTC-LOGIN-005/));
  const lie = automationFixture((dir, { result }) => { result.filesChanged = [{ path: 'pages/X.js', action: 'created', reason: 'r' }]; writeJ(dir, 'automation-result.json', result); });
  assert.ok(has(lie, /NO_CHANGES_EXISTING_COVERAGE must not list filesChanged/));
  const outside = automationFixture((dir, { result }) => { result.decision = 'NEW_AUTOMATION'; result.filesChanged = [{ path: 'support/hooks.js', action: 'modified', reason: 'r' }]; writeJ(dir, 'automation-result.json', result); });
  assert.ok(has(outside, /outside the writable areas: support\/hooks.js/));
  const pending = automationFixture((dir, { matrix }) => { matrix.rows[0].automation = { status: 'PENDING' }; writeJ(dir, 'traceability-matrix.json', matrix); });
  assert.ok(has(pending, /automation status is still PENDING/));
  const foreignTag = automationFixture((dir, { result }) => { result.executionTags.push('@Regression'); writeJ(dir, 'automation-result.json', result); });
  assert.ok(has(foreignTag, /executionTags contains @Regression/));
});

test('review validation: application defects are not automation-quality failures', () => {
  const manualDir = buildSample(tmp());
  const dir = tmp();
  const checks = ['REQUIREMENT_COVERAGE', 'MANUAL_EXECUTION_EVIDENCE', 'TRACEABILITY', 'SKILL_COMPLIANCE', 'SECURITY_COMPLIANCE', 'ARTIFACT_INTEGRITY'].map((id) => ({ id, name: id, result: 'PASS', evidence: 'verified' }));
  const base = { meta: META, status: 'APPROVED', summary: 'ok', checks, findings: [], requirementCoverage: [1, 2, 3, 4, 5].map((n) => ({ requirementId: `REQ-LOGIN-00${n}`, covered: true, note: '' })), applicationDefectsAcknowledged: ['DEF-001'] };
  writeJ(dir, 'agent-handoff.json', { meta: META, fromAgent: 'review-agent', toAgent: 'publisher', status: 'READY', summary: 's', outputs: ['review-result.json'], openQuestions: [], blockers: [] });
  const run = (review) => { writeJ(dir, 'review-result.json', review); return validateReviewStage({ dir, manualDir, runContext: { meta: META } }); };
  const appDefect = { severity: 'HIGH', kind: 'APPLICATION_DEFECT', file: 'features/AdminLogin.feature', issue: 'App shows no failure message', impact: 'requirement violated', fix: 'fix the application', preExisting: false };
  assert.deepEqual(run({ ...base, findings: [appDefect] }).errors, [], 'APPROVED with an acknowledged application defect is valid');
  assert.ok(run({ ...base, status: 'CHANGES_REQUIRED', findings: [appDefect] }).errors.some((e) => /CHANGES_REQUIRED needs at least one new/.test(e)));
  const quality = { ...appDefect, kind: 'AUTOMATION_QUALITY', severity: 'BLOCKER' };
  assert.ok(run({ ...base, findings: [quality] }).errors.some((e) => /APPROVED is inconsistent/.test(e)));
  assert.deepEqual(run({ ...base, status: 'CHANGES_REQUIRED', findings: [quality] }).errors, []);
  assert.deepEqual(run({ ...base, findings: [{ ...quality, preExisting: true }] }).errors, [], 'pre-existing issues do not block');
  assert.ok(run({ ...base, checks: checks.slice(1) }).errors.some((e) => /mandatory check REQUIREMENT_COVERAGE is missing/.test(e)));
});

// ---------------------------------------------------------------- classification + scoped execution
test('classification: genuine application defects are not blamed on automation', () => {
  assert.equal(classifyFailure({ message: 'AssertionError: Expected a visible authentication failure message', manualStatus: 'FAIL' }).classification, 'APPLICATION_DEFECT');
  assert.equal(classifyFailure({ message: 'AssertionError: Expected x', manualStatus: 'PASS' }).classification, 'AUTOMATION_CODE_DEFECT');
  assert.equal(classifyFailure({ message: 'AssertionError: Expected x', clarificationRequired: true }).classification, 'REQUIREMENT_AMBIGUITY');
  assert.equal(classifyFailure({ message: 'AssertionError: Expected x' }).classification, 'APPLICATION_DEFECT');
  assert.equal(classifyFailure({ message: 'getaddrinfo ENOTFOUND qa.example.test' }).classification, 'INFRASTRUCTURE_ISSUE');
  assert.equal(classifyFailure({ message: 'HTTP 502 Bad Gateway' }).classification, 'ENVIRONMENT_ISSUE');
  assert.equal(classifyFailure({ message: 'QA_ADMIN_EMAIL must be configured' }).classification, 'TEST_DATA_ISSUE');
  assert.equal(classifyFailure({ message: '401 Unauthorized' }).classification, 'AUTHENTICATION_ISSUE');
  assert.equal(classifyFailure({ message: 'TypeError: this.adminLoginPage.foo is not a function' }).classification, 'AUTOMATION_CODE_DEFECT');
  assert.equal(classifyFailure({ message: 'Undefined. Implement with the following snippet:' }).classification, 'AUTOMATION_CODE_DEFECT');
  const navTimeout = { message: 'page.waitForURL: Timeout 15000ms exceeded', step: 'I authenticate with the QA email and password once' };
  assert.equal(classifyFailure(navTimeout).classification, 'AUTHENTICATION_ISSUE');
  assert.equal(classifyFailure({ ...navTimeout, manualStatus: 'FAIL' }).classification, 'APPLICATION_DEFECT', 'login that fails manually too is the application');
  assert.equal(classifyFailure({ ...navTimeout, manualStatus: 'PASS' }).classification, 'AUTHENTICATION_ISSUE');
  const feedbackWait = { message: 'locator.waitFor: Timeout 10000ms exceeded. waiting for getByText(/invalid|unable to (?:log in|sign in)/i)', step: 'I submit a reserved synthetic unregistered identifier and password once' };
  assert.equal(classifyFailure({ ...feedbackWait, manualStatus: 'FAIL' }).classification, 'APPLICATION_DEFECT', 'a wait for required feedback that never appears is an application defect when manual testing saw the same');
  assert.equal(classifyFailure({ ...feedbackWait, manualStatus: 'PASS' }).classification, 'AUTOMATION_CODE_DEFECT');
  assert.equal(classifyFailure(feedbackWait).classification, 'ENVIRONMENT_ISSUE');
});

const reportWith = (scenarios) => [{ elements: scenarios.map(([name, tags, status, message]) => ({ type: 'scenario', name, tags: tags.map((t) => ({ name: t })), steps: [{ keyword: 'Then ', name: 'a step', result: status === 'passed' ? { status } : { status, error_message: message } }] })) }];

test('classification: Cucumber reports are summarised with manual corroboration', () => {
  const automation = { coverage: [{ testCaseId: 'MTC-LOGIN-005', requirementIds: ['REQ-LOGIN-005'], tags: ['@LOGIN-005'] }] };
  const index = buildTagIndex({ automationResult: automation, manualResults: { executions: [{ testCaseId: 'MTC-LOGIN-005', status: 'FAIL' }] }, requirements: { requirements: [] } });
  const s = summarizeCucumberReport(reportWith([['ok', ['@LOGIN-001'], 'passed'], ['bad', ['@LOGIN-005'], 'failed', 'AssertionError: Expected failure feedback\nat secret.js']]), { tagIndex: index });
  assert.deepEqual(s.totals, { scenarios: 2, passed: 1, failed: 1, undefined: 0, skipped: 0 });
  assert.equal(s.failures[0].classification, 'APPLICATION_DEFECT');
  assert.equal(s.failures[0].confidence, 'high');
});

test('scoped execution: only validated paths and tags are accepted (never the full suite)', () => {
  const allowed = ['features/AdminLogin.feature'];
  const args = buildCucumberArgs({ paths: allowed, tags: ['@LOGIN-001', '@LOGIN-002', '@LOGIN-001'], allowedPaths: allowed });
  assert.deepEqual(args, [path.join('support', 'run-tests-with-report.js'), 'features/AdminLogin.feature', '--tags', '@LOGIN-001 or @LOGIN-002']);
  assert.throws(() => buildCucumberArgs({ paths: allowed, tags: [], allowedPaths: allowed }), /full suite is never run/);
  assert.throws(() => buildCucumberArgs({ paths: ['features/Dashboard.feature'], tags: ['@A'], allowedPaths: allowed }), /not part of the target module/);
  assert.throws(() => buildCucumberArgs({ paths: allowed, tags: ['@A; rm -rf /'], allowedPaths: allowed }), /Invalid tag/);
  assert.throws(() => buildCucumberArgs({ paths: [], tags: ['@A'], allowedPaths: allowed }));
});

function harness({ runs, corrections = [] }) {
  const queue = [...runs];
  const calls = { corrections: 0, saved: 0 };
  return {
    calls,
    options: {
      paths: ['features/AdminLogin.feature'], tags: ['@LOGIN-001', '@LOGIN-005'], allowedPaths: ['features/AdminLogin.feature'], tagIndex: {}, maxCorrections: 2, executionDir: tmp(), env: {},
      runner: () => ({ exitCode: 0, log: 'log', report: queue.shift() }),
      saver: () => { calls.saved += 1; },
      corrector: async () => { calls.corrections += 1; return corrections.shift() || { status: 'OK' }; }
    }
  };
}
const autoFail = (tag) => reportWith([['s', [tag], 'failed', 'TypeError: this.x is not a function']]);
const appFail = (tag) => reportWith([['s', [tag], 'failed', 'AssertionError: Expected visible message']]);
const pass = (tag) => reportWith([['s', [tag], 'passed']]);

test('scoped execution: a passing run needs no correction', async () => {
  const h = harness({ runs: [pass('@LOGIN-001')] });
  const r = await executeWithCorrections(h.options);
  assert.equal(r.finalStatus, 'PASSED');
  assert.equal(h.calls.corrections, 0);
});

test('scoped execution: application defects are reported and never "corrected"', async () => {
  const h = harness({ runs: [appFail('@LOGIN-005')] });
  const r = await executeWithCorrections(h.options);
  assert.equal(r.finalStatus, 'FAILED');
  assert.equal(h.calls.corrections, 0, 'no correction attempt for a non-automation failure');
  assert.equal(r.outstanding.length, 1);
  assert.ok(r.notes.some((n) => /no correction attempted/.test(n)));
});

test('scoped execution: genuine automation defects get bounded corrections and failures stay visible', async () => {
  const fixed = harness({ runs: [autoFail('@LOGIN-001'), pass('@LOGIN-001')] });
  const ok = await executeWithCorrections(fixed.options);
  assert.equal(ok.finalStatus, 'PASSED');
  assert.equal(ok.corrections.used, 1);
  assert.equal(ok.attempts[0].failures.length, 1, 'the original failure is preserved in the record');

  const stuck = harness({ runs: [autoFail('@LOGIN-001'), autoFail('@LOGIN-001'), autoFail('@LOGIN-001'), autoFail('@LOGIN-001')] });
  const bad = await executeWithCorrections(stuck.options);
  assert.equal(bad.finalStatus, 'FAILED');
  assert.equal(stuck.calls.corrections, 2, 'maximum of two correction attempts');
  assert.equal(bad.attempts.length, 3);
  assert.ok(bad.notes.some((n) => /Correction limit reached/.test(n)));
});

test('scoped execution: a failed correction session stops the loop and a missing report is an ERROR', async () => {
  const h = harness({ runs: [autoFail('@LOGIN-001')], corrections: [{ status: 'FAILED' }] });
  assert.equal((await executeWithCorrections(h.options)).finalStatus, 'FAILED');
  const none = harness({ runs: [null] });
  const r = await executeWithCorrections(none.options);
  assert.equal(r.finalStatus, 'ERROR');
});

// ---------------------------------------------------------------- environment preflight
const okFetch = (overrides = {}) => async (url) => {
  const u = new URL(url);
  if (overrides[u.pathname]) return overrides[u.pathname];
  return { status: 200, headers: { 'content-type': 'text/html' }, body: u.pathname === '/login' ? '<title>Login</title>Email/Username' : '' };
};
const preflight = (extra = {}) => runEnvironmentPreflight({ baseUrl: 'https://qa.example.test', env: {}, resolver: async () => [{ address: '203.0.113.9', family: 4 }], fetcher: okFetch(), ...extra });

test('preflight: passes for an approved reachable QA host', async () => {
  process.env.AI_QA_ALLOWED_HOST_PATTERNS = 'qa.example.test';
  process.env.AI_QA_DENIED_HOST_PATTERNS = '';
  const r = await preflight();
  assert.equal(r.overall, 'PASS', r.blockers.join());
  assert.ok(r.checks.some((c) => c.name === 'DNS resolution' && c.status === 'PASS'));
});

test('preflight: failures are specific blockers', async () => {
  process.env.AI_QA_ALLOWED_HOST_PATTERNS = 'qa.example.test';
  assert.match((await preflight({ resolver: async () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; } })).blockers.join(), /did not resolve: ENOTFOUND/);
  assert.match((await preflight({ resolver: async () => [{ address: '10.0.0.5', family: 4 }] })).blockers.join(), /private\/loopback/);
  assert.equal((await preflight({ resolver: async () => [{ address: '10.0.0.5', family: 4 }], env: { AI_QA_ALLOW_PRIVATE_NETWORK: 'true' } })).overall, 'PASS');
  assert.match((await preflight({ fetcher: okFetch({ '/login': { status: 502, headers: {}, body: '' } }) })).blockers.join(), /HTTP 502/);
  assert.match((await preflight({ fetcher: okFetch({ '/login': { status: 302, headers: { location: 'https://elsewhere.example.org/' }, body: '' } }) })).blockers.join(), /outside the approved origin/);
  assert.match((await preflight({ baseUrl: 'https://evil.example.org' })).blockers.join(), /not in AI_QA_ALLOWED_HOST_PATTERNS/);
  const tunnel = await preflight({ fetcher: okFetch({ '/login': { status: 200, headers: { 'content-type': 'text/html' }, body: 'You are about to connect to a developer tunnel at: x' } }) });
  assert.equal(tunnel.overall, 'PASS');
  assert.ok(tunnel.checks.some((c) => c.name === 'Tunnel warning page' && c.status === 'WARN'));
});

// ---------------------------------------------------------------- patch tooling (real git, temp repo)
function tempRepo() {
  const dir = tmp();
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.test');
  git('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'features'));
  fs.mkdirSync(path.join(dir, 'support'));
  fs.writeFileSync(path.join(dir, 'features', 'a.feature'), 'Feature: a\n');
  fs.writeFileSync(path.join(dir, 'support', 'hooks.js'), '// hooks\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { dir, git };
}

test('patch tools: only allowed paths are exported; outside changes and deletions are refused', () => {
  const { dir, git } = tempRepo();
  const prefixes = ['features/', 'pages/', 'step_definitions/', 'utils/'];
  fs.appendFileSync(path.join(dir, 'features', 'a.feature'), '  Scenario: new\n');
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(path.join(dir, 'pages', 'P.js'), 'module.exports = class P {};\n');
  const out = path.join(dir, 'ai-qa-out', 'x.patch');
  const info = collectPatch({ repoRoot: dir, allowedPrefixes: prefixes, outFile: out });
  assert.deepEqual(info.files.map((f) => f.path).sort(), ['features/a.feature', 'pages/P.js']);
  assert.deepEqual(verifyPatch({ patchFile: out, allowedPrefixes: prefixes }).problems, []);
  assert.equal(git('diff', '--cached', '--name-only').trim(), '', 'index left clean');

  fs.appendFileSync(path.join(dir, 'support', 'hooks.js'), '// tamper\n');
  assert.throws(() => collectPatch({ repoRoot: dir, allowedPrefixes: prefixes, outFile: out }), /outside the writable areas: support\/hooks.js/);
  git('checkout', '--', 'support/hooks.js');

  fs.rmSync(path.join(dir, 'features', 'a.feature'));
  assert.throws(() => collectPatch({ repoRoot: dir, allowedPrefixes: prefixes, outFile: out }), /Deleting files is not permitted/);
});

test('patch tools: hostile patches are rejected statically', () => {
  const prefixes = ['features/', 'pages/'];
  const check = (body) => { const f = path.join(tmp(), 'p.patch'); fs.writeFileSync(f, body); return verifyPatch({ patchFile: f, allowedPrefixes: prefixes }).problems.join(); };
  assert.match(check('diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\nnew file mode 100644\n'), /outside the writable areas/);
  assert.match(check('diff --git a/features/../x b/features/../x\n'), /outside the writable areas/);
  assert.match(check('diff --git a/features/a b/features/a\ndeleted file mode 100644\n'), /deletion/);
  assert.match(check('diff --git a/features/l b/features/l\nnew file mode 120000\n'), /symbolic links/);
  assert.match(check('diff --git a/features/e b/features/e\nnew file mode 100755\n'), /executable/);
  assert.match(check('diff --git a/features/a b/features/b\nrename from features/a\n'), /rename/);
  assert.match(check('diff --git a/features/a b/features/a\nGIT binary patch\n'), /binary/);
  assert.match(check('x'.repeat(600 * 1024)), /exceeds/);
  assert.equal(check('diff --git a/features/a b/features/a\n--- a/features/a\n+++ b/features/a\n'), '');
});

// ---------------------------------------------------------------- comment + publishing
test('comment: renders statuses, results, coverage and never leaks sensitive text', () => {
  const root = tmp();
  fs.cpSync(buildSample(tmp()), path.join(root, 'manual'), { recursive: true });
  writeJ(path.join(root, 'manual'), 'artifact-manifest.json', { validation: { passed: true, errors: [], warnings: [] } });
  fs.mkdirSync(path.join(root, 'preflight'));
  writeJ(path.join(root, 'preflight'), 'claude.json', { kind: 'claude', overall: 'PENDING_CONFIGURATION', checks: [], blockers: ['Claude credentials are not configured: ANTHROPIC_API_KEY is not set'] });
  const body = renderComment({ issueNumber: 7, runId: '100', repository: 'acme/onezae', needs: { 'validate-issue': { result: 'success' }, 'manual-testing-agent': { result: 'skipped' } }, outRoot: root, prUrl: 'https://github.com/acme/onezae/pull/9', branch: 'ai-qa/issue-7-100', extraBlockers: ['leaked real.person@corp.com'] });
  assert.match(body, /<!-- ai-qa-run issue=7 -->/);
  assert.match(body, /\| Manual testing agent \| ⏭️ NOT_EXECUTED \|/);
  assert.match(body, /PASS 4 · FAIL 1 · BLOCKED 0 · NOT_EXECUTED 0/);
  assert.match(body, /Draft pull request: https:\/\/github.com\/acme\/onezae\/pull\/9/);
  assert.match(body, /ANTHROPIC_API_KEY is not set/);
  assert.match(body, /Nothing here was merged and the issue was not closed/);
  assert.ok(body.length < 60000);

  writeJ(path.join(root, 'manual'), 'artifact-manifest.json', { validation: { passed: false, errors: ['requirements.json: sensitive content detected (email)'], warnings: [] } });
  const withheld = renderComment({ issueNumber: 7, runId: '100', repository: 'acme/onezae', needs: {}, outRoot: root });
  assert.match(withheld, /failed validation/);
  assert.ok(!/MTC-LOGIN-001|DEF-001/.test(withheld), 'unvalidated agent output is never published');
});

test('publishing: an eligible patch is re-verified, the PR is a draft, nothing merges or closes, no report is committed', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'execution'));
  fs.cpSync(buildSample(tmp()), path.join(root, 'manual'), { recursive: true });
  fs.writeFileSync(path.join(root, 'execution', 'final.patch'), 'diff --git a/features/a.feature b/features/a.feature\n--- a/features/a.feature\n+++ b/features/a.feature\n@@ -1 +1,2 @@\n Feature: a\n+  Scenario: c\n');
  const writable = ['features/', 'pages/', 'step_definitions/', 'utils/'];
  // Eligibility is decided by decidePublishing (see publish-decision.test.js); planPublish only acts on an eligible verdict.
  const decision = { decision: 'COMMENT_AND_DRAFT_PR', prStatus: 'ELIGIBLE', createPr: true, primaryReason: { code: 'ELIGIBLE' }, patch: { files: ['features/a.feature'] } };
  const plan = planPublish({ decision, issueNumber: 7, runId: '100', outRoot: root, writablePaths: writable });
  assert.equal(plan.branch, 'ai-qa/issue-7-100');
  assert.ok(plan.create && plan.patch);

  assert.equal(planPublish({ decision: { ...decision, createPr: false }, issueNumber: 7, runId: '100', outRoot: root, writablePaths: writable }).create, false);
  const bad = path.join(root, 'execution', 'final.patch');
  fs.writeFileSync(bad, 'diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\nnew file mode 100644\n');
  assert.match(planPublish({ decision, issueNumber: 7, runId: '100', outRoot: root, writablePaths: writable }).reasons.join(), /patch rejected/);
  assert.throws(() => planPublish({ decision, issueNumber: '7; rm', runId: '1', outRoot: root, writablePaths: writable }), /Invalid issue number/);
  assert.throws(() => planPublish({ decision, issueNumber: 7, runId: '../x', outRoot: root, writablePaths: writable }), /Invalid/);

  const result = executePublish({ plan, issueNumber: 7, runId: '100', repository: 'acme/onezae', baseBranch: 'main', title: 't', bodyFile: 'b.md', dryRun: true, exec: () => { throw new Error('must not run'); } });
  const joined = result.actions.join('\n');
  assert.match(joined, /gh pr create --draft --base main --head ai-qa\/issue-7-100/);
  assert.match(joined, /git push origin HEAD:refs\/heads\/ai-qa\/issue-7-100/);
  assert.match(joined, /git add -- features\/a\.feature/);
  assert.ok(!/docs\/|ai-qa-out/.test(joined), 'QA reports are never committed');
  assert.ok(!/merge|--force|issue close|gh issue/.test(joined), 'never merges, force-pushes or closes the issue');
});

test('publishing: the sticky comment is updated in place, otherwise created', () => {
  const calls = [];
  const marker = '<!-- ai-qa-run issue=7 -->';
  const existing = JSON.stringify({ id: 42, head: `${marker}\n## x`, type: 'Bot' });
  assert.deepEqual(upsertComment({ repository: 'a/b', issueNumber: 7, bodyFile: 'c.md', exec: (f, a) => { calls.push(a); return a.includes('--paginate') ? existing : ''; } }), { action: 'updated', id: 42 });
  assert.ok(calls.some((a) => a.includes('PATCH') && a.some((x) => String(x).includes('comments/42'))));
  const created = [];
  assert.deepEqual(upsertComment({ repository: 'a/b', issueNumber: 7, bodyFile: 'c.md', exec: (f, a) => { created.push(a); return ''; } }), { action: 'created' });
  assert.ok(created.some((a) => a.includes('POST')));
  const human = JSON.stringify({ id: 5, head: `${marker}`, type: 'User' });
  assert.equal(upsertComment({ repository: 'a/b', issueNumber: 7, bodyFile: 'c.md', exec: (f, a) => (a.includes('--paginate') ? human : '') }).action, 'created', 'a human-authored lookalike is never edited');
});

test('the committed reference sample is complete, valid and fully trackable in a clean checkout', () => {
  const dir = path.join(__dirname, '..', 'examples', 'manual-sample');
  const r = validateManualStage({ dir, runContext: { meta: META }, maxScenarios: 5 });
  assert.deepEqual(r.errors, [], 'the sample the agents read must itself pass the validator');
  const files = fs.readdirSync(dir, { recursive: true }).map((f) => path.join('ai-qa', 'examples', 'manual-sample', f).split(path.sep).join('/'));
  const root = path.join(__dirname, '..', '..');
  const ignored = files.filter((f) => fs.statSync(path.join(root, f)).isFile() && require('node:child_process').spawnSync('git', ['check-ignore', '-q', f], { cwd: root }).status === 0);
  assert.deepEqual(ignored, []);
});

test('scoped run: zero scenarios, zero steps or all-skipped steps are never PASSED', async () => {
  const run = (report) => executeWithCorrections({ paths: ['features/AdminLogin.feature'], tags: ['@LOGIN-001'], allowedPaths: ['features/AdminLogin.feature'], tagIndex: {}, maxCorrections: 0, corrector: null, executionDir: tmp(), runner: () => ({ exitCode: 0, log: '', report }), saver: () => {} });
  const scenario = (steps) => [{ elements: [{ type: 'scenario', tags: [{ name: '@LOGIN-001' }], steps }] }];
  const step = (status) => ({ name: 's', result: { status } });
  for (const [label, report] of [['empty report', []], ['no features', null], ['zero steps', scenario([])], ['all skipped', scenario([step('skipped'), step('skipped')])], ['all pending', scenario([step('pending')])]]) {
    const r = await run(report);
    assert.equal(r.finalStatus, 'ERROR', label);
    assert.match(r.notes.join(' '), label === 'no features' ? /no JSON report/ : /nothing was verified/, label);
  }
  assert.equal((await run(scenario([step('passed'), step('passed')]))).finalStatus, 'PASSED', 'a scenario with passing steps still passes');
});

test('automation stage: a failed patch verification (handoff BLOCKED / stage FAILED / patch removed) makes the artifacts INVALID so execution never starts', () => {
  const dir = tmp();
  const manualDir = buildSample(tmp());
  const cases = readJ(manualDir, 'manual-test-cases.json').testCases;
  const cov = cases.map((c) => ({ testCaseId: c.id, requirementIds: c.requirementIds, status: 'COVERED', featureFile: 'features/AdminLogin.feature', scenarioName: 'x', tags: ['@LOGIN-001'], rationale: 'r' }));
  const base = { meta: META, decision: 'NO_CHANGES_EXISTING_COVERAGE', coverage: cov, filesChanged: [], executionTags: ['@LOGIN-001'], executionPaths: ['features/AdminLogin.feature'], duplicateFindings: [], preExistingViolations: [] };
  const handoff = (status) => ({ meta: META, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', status, summary: 's', outputs: ['automation-result.json'], openQuestions: [], blockers: status === 'BLOCKED' ? ['Patch verification failed: path outside the writable areas: .github/x.yml'] : [] });
  const matrix = { meta: META, stage: 'automation', rows: [] };
  const errorsFor = ({ result = base, status = 'READY', patch, stageRun }) => {
    writeJ(dir, 'automation-result.json', result); writeJ(dir, 'traceability-matrix.json', matrix); writeJ(dir, 'agent-handoff.json', handoff(status));
    for (const f of ['automation.patch', 'stage-run.json']) fs.rmSync(path.join(dir, f), { force: true });
    if (patch !== undefined) fs.writeFileSync(path.join(dir, 'automation.patch'), patch);
    if (stageRun) writeJ(dir, 'stage-run.json', stageRun);
    return validateAutomationStage({ dir, manualDir, runContext: { meta: META, writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'] } }).errors;
  };
  const has = (errors, re) => errors.some((e) => re.test(e));
  assert.ok(has(errorsFor({ status: 'BLOCKED' }), /did not complete \(handoff BLOCKED\)/), 'BLOCKED handoff');
  assert.ok(has(errorsFor({ stageRun: { stage: 'automation', status: 'FAILED', reason: 'Patch verification failed: x' } }), /ended with status FAILED/), 'failed stage-run');
  const code = { ...base, decision: 'NEW_AUTOMATION', filesChanged: [{ path: 'features/AdminLogin.feature', action: 'modified', reason: 'r' }] };
  assert.ok(has(errorsFor({ result: code }), /no automation patch was exported/), 'code decision with the patch removed after a failed verification');
  assert.ok(has(errorsFor({ result: code, patch: 'diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\nnew file mode 100644\n' }), /automation patch verification failed/), 'a bad patch is re-verified here too');
  assert.ok(has(errorsFor({ patch: 'diff --git a/features/a.feature b/features/a.feature\n--- a/features/a.feature\n+++ b/features/a.feature\n@@ -1 +1,2 @@\n Feature: a\n+  # c\n' }), /NO_CHANGES_EXISTING_COVERAGE but a non-empty automation patch/));
  assert.ok(!has(errorsFor({ stageRun: { stage: 'automation', status: 'OK' }, patch: '' }), /did not complete|ended with status|patch/), 'a clean mapping-only run is unaffected');
});
