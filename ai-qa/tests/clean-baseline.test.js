'use strict';

/**
 * The clean POC baseline (branch poc/ai-qa-clean-framework): features/, pages/ and step_definitions/ hold only .gitkeep until the
 * AI QA workflow generates automation from scratch. These tests pin everything that has to keep working on an EMPTY application
 * automation baseline, using hermetic temporary projects (never the repository's own automation, which may be empty or generated):
 *
 *   - Cucumber accepts an empty baseline, and a run that executes zero scenarios can never pass (no HTML report either);
 *   - the module registry reports the missing coverage as NEW and the validator refuses "existing coverage" that does not exist;
 *   - brand-new files (feature, page object, steps) are captured in the generated patch, verified, and applyable;
 *   - a draft PR is only for meaningful automation source, is branched from the checked-out POC branch and targets it, never main;
 *   - both workflows can be dispatched on the POC branch and handle the empty baseline without a misleading PASS;
 *   - no per-module credential is required, and no secret appears in the copied Claude settings or the regression fixtures.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const YAML = require('yaml');

const { makeTempProject, installEmptyBaseline, AUTOMATION_DIRS } = require('./fixtures/temp-project');
const { startLoginApp, VALID } = require('./fixtures/login-app');
const { buildIssueContext, loadConfig, moduleAutomation } = require('../lib/issue');
const { validateAutomationStage } = require('../lib/stage-validate');
const { collectPatch, verifyPatch, meaningfulAutomationFiles } = require('../lib/patch-tools');
const { planPublish, executePublish, assertPublishRouting } = require('../lib/publish');
const { REPO_ROOT, readJson } = require('../lib/util');
const { buildSample, META } = require('./fixtures/sample-manual');

const WRITABLE = ['features/', 'pages/', 'step_definitions/', 'utils/'];
const POC = 'poc/ai-qa-clean-framework';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-clean-'));
const writeJ = (dir, name, value) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2)); };
const workflow = (name) => YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8'));
const stepsOf = (wf, job) => wf.jobs[job].steps;

const NEW_FILES = {
  'features/Customers.feature': 'Feature: Customers\n\n  @Customers @CUST-001\n  Scenario: The customers list is shown\n    Given the QA admin is signed in\n    Then the customers list should be visible\n',
  'pages/CustomersPage.js': "class CustomersPage {\n  constructor(page) {\n    this.page = page;\n    this.list = page.getByRole('table');\n  }\n}\n\nmodule.exports = CustomersPage;\n",
  'step_definitions/Customers.steps.js': "const { Then } = require('@cucumber/cucumber');\nconst CustomersPage = require('../pages/CustomersPage');\n\nThen('the customers list should be visible', async function () {\n  await this.pageObject(CustomersPage).list.waitFor();\n});\n"
};
const writeNewFiles = (dir, files = NEW_FILES) => {
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
};

function runRunner(proj, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['support/run-tests-with-report.js', ...args, '--format', 'summary'], { cwd: proj.dir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

// ================================================================== 1. the clean baseline itself + Cucumber
test('the empty baseline holds only .gitkeep and the framework needs no application file to load', () => {
  const proj = makeTempProject({ baseline: false });
  for (const name of AUTOMATION_DIRS) assert.deepEqual(fs.readdirSync(path.join(proj.dir, name)), ['.gitkeep'], name);
  // The framework code itself must not require any application page, step or feature.
  for (const rel of ['support/hooks.js', 'support/testRecords.js', 'support/syntheticData.js', 'support/run-tests-with-report.js']) {
    const source = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/require\(\s*['"]\.\.\/(?:pages|step_definitions|features)\//.test(source), `${rel} must not require application automation`);
  }
  const cucumberConfig = fs.readFileSync(path.join(REPO_ROOT, 'cucumber.js'), 'utf8');
  assert.ok(!/AdminLogin|Dashboard|ActiveRides/.test(cucumberConfig), 'cucumber.js names no individual application feature');
  assert.match(cucumberConfig, /features\/\*\*\/\*\.feature/);
});

test('Cucumber: an empty baseline is valid for the dry run, but a real run that executes zero scenarios FAILS (never a pass, no HTML report)', { timeout: 120000 }, async () => {
  const proj = makeTempProject({ baseline: false });
  const dry = spawnSync(process.execPath, [path.join('node_modules', '@cucumber', 'cucumber', 'bin', 'cucumber.js'), '--dry-run'], { cwd: proj.dir, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /0 scenarios/);

  for (const args of [[], ['--tags', '@LOGIN-001'], ['features/Missing.feature']]) {
    const run = await runRunner(proj, args, { ...process.env, CI: 'true', HEADLESS: 'true' });
    assert.notEqual(run.status, 0, `${args.join(' ') || 'no arguments'} must not succeed on an empty baseline\n${run.out}`);
    assert.ok(!fs.existsSync(path.join(proj.dir, 'reports', 'html-report')), 'no report is rendered for a run that proved nothing');
  }
  const plain = await runRunner(proj, [], { ...process.env, CI: 'true', HEADLESS: 'true' });
  assert.match(plain.out, /NO_SCENARIOS_EXECUTED/);
  assert.match(plain.out, /not a passing run/);
});

test('Cucumber: scenarios that really execute pass and are reported; a tag that matches nothing still fails', { timeout: 240000 }, async () => {
  const proj = makeTempProject();
  const app = await startLoginApp();
  const env = { ...process.env, CI: 'true', HEADLESS: 'true', BASE_URL: app.origin, QA_ADMIN_EMAIL: VALID.email, QA_ADMIN_PASSWORD: VALID.password, ADMIN_LANDING_PATH: '/dashboard', SCREENSHOT_PATH: path.join(proj.dir, 'screenshots'), VIDEO_PATH: path.join(proj.dir, 'videos') };
  try {
    const ok = await runRunner(proj, ['features/AdminLogin.feature', '--tags', '@LOGIN-001'], env);
    assert.equal(ok.status, 0, ok.out);
    assert.ok(fs.existsSync(path.join(proj.dir, 'reports', 'html-report', 'index.html')));
    const none = await runRunner(proj, ['features/AdminLogin.feature', '--tags', '@NO-SUCH-TAG'], env);
    assert.notEqual(none.status, 0, none.out);
    assert.match(none.out, /NO_SCENARIOS_EXECUTED/);
    assert.ok(!fs.existsSync(path.join(proj.dir, 'reports', 'html-report')), 'the previous run\'s report is removed, never reused');
  } finally {
    await app.close();
  }
});

test('hooks: page objects are scenario-scoped and created on demand (no application page is known to the framework)', { timeout: 120000 }, async () => {
  const proj = makeTempProject({ baseline: false });
  fs.writeFileSync(path.join(proj.dir, 'features', 'Probe.feature'), 'Feature: probe\n\n  @PROBE-1\n  Scenario: one request returns one instance\n    Given a probe page object is requested twice\n    Then both requests returned the same instance on the scenario page\n\n  @PROBE-2\n  Scenario: the next scenario gets a fresh instance\n    Then the page object differs from the previous scenario\n');
  fs.writeFileSync(path.join(proj.dir, 'step_definitions', 'Probe.steps.js'), `const assert = require('node:assert/strict');
const { Given, Then } = require('@cucumber/cucumber');
class Probe { constructor(page) { this.page = page; } }
let previous;
Given('a probe page object is requested twice', async function () { this.first = this.pageObject(Probe); this.second = this.pageObject(Probe); previous = this.first; });
Then('both requests returned the same instance on the scenario page', async function () { assert.equal(this.first, this.second); assert.equal(this.first.page, this.page); });
Then('the page object differs from the previous scenario', async function () { assert.notEqual(this.pageObject(Probe), previous); assert.throws(() => this.pageObject('nope'), /needs a Page Object class/); });
`);
  const run = await runRunner(proj, ['--tags', '@PROBE-1 or @PROBE-2'], { ...process.env, CI: 'true', HEADLESS: 'true', SCREENSHOT_PATH: path.join(proj.dir, 'screenshots'), VIDEO_PATH: path.join(proj.dir, 'videos') });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /2 scenarios \(2 passed\)/);
});

// ================================================================== 2. module registry on an empty baseline
const FORM = (module) => `### Target module\n\n${module}\n\n### Feature description\n\nThe ${module} module for the admin role.\n\n### Acceptance criteria\n\n- The ${module} page is reachable.\n- The ${module} page lists its records.\n\n### Requirement document references\n\n_No response_\n\n### Application flows\n\n1. Sign in as the QA admin.\n2. Open ${module}.\n\n### Application flow references\n\n_No response_\n\n### Environment\n\nQA\n\n### Testing scope\n\nRead-only.\n\n### Expected deliverables\n\n- Manual test cases\n- Automation coverage mapping\n`;

test('registry: on an empty baseline every enabled module reports NEW with every registered file missing', () => {
  const root = tmp();
  installEmptyBaseline(root);
  const { config, limits } = loadConfig(REPO_ROOT);
  const enabled = Object.entries(config.modules).filter(([, m]) => m.enabled);
  assert.ok(enabled.length >= 10);
  for (const [name, entry] of enabled) {
    const automation = moduleAutomation(entry, root);
    assert.equal(automation.status, 'NEW', name);
    assert.deepEqual(automation.existing, [], `${name}: nothing exists to reuse`);
    assert.ok(automation.missing.length >= 3, name);
    const ctx = buildIssueContext({ body: FORM(entry.displayName), title: 'T', number: 9, author: 'octo', repository: 'acme/onezae', runId: '9', commitSha: 'abcdef1', config, limits, env: {}, repoRoot: root });
    assert.equal(ctx.validation.valid, true, `${name}: ${ctx.validation.errors.join()}`);
    assert.equal(ctx.moduleAutomation.status, 'NEW', `${name}: the issue is ACCEPTED and the missing coverage is reported, not hidden`);
  }
});

test('registry: the same module flips to EXISTING only when its feature file really exists, and an empty placeholder directory never counts', () => {
  const root = tmp();
  installEmptyBaseline(root);
  const login = loadConfig(REPO_ROOT).config.modules.Login;
  assert.equal(moduleAutomation(login, root).status, 'NEW');
  fs.writeFileSync(path.join(root, 'features', 'AdminLogin.feature'), 'Feature: Login\n');
  assert.equal(moduleAutomation(login, root).status, 'EXISTING');
  assert.deepEqual(moduleAutomation(login, root).missing, ['pages/AdminLoginPage.js', 'step_definitions/AdminLogin.steps.js'], 'the page object and steps are still listed for creation');
});

test('automation validation: "existing coverage" that does not exist on an empty baseline is rejected, not trusted', () => {
  const root = tmp();
  installEmptyBaseline(root);
  const manualDir = buildSample(tmp());
  const dir = tmp();
  const names = ['Display the required login controls', 'Reject blank credentials with visible validation', 'Authenticate with a valid QA email and password', 'Reject a known QA email or username with an incorrect password', 'Reject an unregistered synthetic identifier'];
  const coverage = names.map((scenarioName, i) => ({ testCaseId: `MTC-LOGIN-00${i + 1}`, requirementIds: [`REQ-LOGIN-00${i + 1}`], status: 'COVERED', featureFile: 'features/AdminLogin.feature', scenarioName, tags: [`@LOGIN-00${i + 1}`], rationale: 'claimed' }));
  writeJ(dir, 'automation-result.json', { meta: META, decision: 'NO_CHANGES_EXISTING_COVERAGE', coverage, filesChanged: [], executionTags: coverage.map((c) => c.tags[0]), executionPaths: ['features/AdminLogin.feature'], duplicateFindings: [], preExistingViolations: [] });
  writeJ(dir, 'traceability-matrix.json', { meta: META, stage: 'automation', rows: coverage.map((c, i) => ({ requirementId: c.requirementIds[0], acceptanceCriterionIds: [`AC-LOGIN-00${i + 1}-1`], testCaseId: c.testCaseId, manualStatus: i === 4 ? 'FAIL' : 'PASS', defectIds: i === 4 ? ['DEF-001'] : [], automation: { status: 'COVERED', featureFile: c.featureFile, scenarioName: c.scenarioName, tags: c.tags } })) });
  writeJ(dir, 'agent-handoff.json', { meta: META, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', status: 'READY', summary: 's', outputs: ['automation-result.json'], openQuestions: [], blockers: [] });
  const verdict = validateAutomationStage({ dir, manualDir, repoRoot: root, runContext: { meta: META, moduleConfig: { featureFiles: ['features/AdminLogin.feature'] }, writablePaths: WRITABLE } });
  assert.equal(verdict.errors.filter((e) => /feature file does not exist: features\/AdminLogin\.feature/.test(e)).length, 5, verdict.errors.join('\n'));
});

// ================================================================== 3. execution can never pass with zero scenarios
test('execution: zero scenarios, a missing report or an unapplied patch are ERROR, never PASSED', async () => {
  const { executeWithCorrections, findMissingAutomationFiles } = require('../lib/scoped-run');
  const run = (report) => executeWithCorrections({ paths: ['features/Customers.feature'], tags: ['@CUST-001'], allowedPaths: ['features/Customers.feature'], tagIndex: {}, maxCorrections: 0, corrector: null, executionDir: tmp(), runner: () => ({ exitCode: 0, log: '', report }), saver: () => {} });
  for (const report of [[], [{ elements: [] }], null]) assert.equal((await run(report)).finalStatus, 'ERROR', JSON.stringify(report));
  const noSteps = [{ elements: [{ type: 'scenario', name: 's', tags: [{ name: '@CUST-001' }], steps: [] }] }];
  assert.equal((await run(noSteps)).finalStatus, 'ERROR', 'a scenario with no executed step proves nothing');
  const root = tmp();
  installEmptyBaseline(root);
  assert.deepEqual(findMissingAutomationFiles({ repoRoot: root, executionPaths: ['features/Customers.feature'], declaredFiles: ['pages/CustomersPage.js'] }), ['features/Customers.feature', 'pages/CustomersPage.js'], 'declared files that are not in the checkout stop the run');
});

// ================================================================== 4. new files are part of the generated patch
test('patch: brand-new feature, page object and step files are captured, verified and applyable on the empty baseline', () => {
  const proj = makeTempProject({ baseline: false });
  writeNewFiles(proj.dir);
  const outFile = path.join(proj.dir, 'ai-qa-out', 'execution', 'final.patch');
  const info = collectPatch({ repoRoot: proj.dir, allowedPrefixes: WRITABLE, outFile });
  assert.deepEqual(info.files.map((f) => `${f.status} ${f.path}`).sort(), Object.keys(NEW_FILES).map((f) => `A ${f}`).sort(), 'untracked NEW files are staged into the patch (not only modifications)');
  assert.equal(info.empty, false);
  const body = fs.readFileSync(outFile, 'utf8');
  for (const rel of Object.keys(NEW_FILES)) assert.match(body, new RegExp(`diff --git a/${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} b/`));
  assert.ok(!/\.gitkeep/.test(body), 'the placeholders are not part of the patch');
  assert.deepEqual(verifyPatch({ patchFile: outFile, allowedPrefixes: WRITABLE }).problems, []);
  assert.deepEqual(meaningfulAutomationFiles(body).sort(), Object.keys(NEW_FILES).sort());

  // A fresh checkout of the same baseline accepts the patch and ends up with exactly the generated files.
  const fresh = makeTempProject({ baseline: false });
  execFileSync('git', ['apply', '--check', outFile], { cwd: fresh.dir });
  execFileSync('git', ['apply', outFile], { cwd: fresh.dir });
  for (const [rel, text] of Object.entries(NEW_FILES)) assert.equal(fs.readFileSync(path.join(fresh.dir, rel), 'utf8'), text);
  assert.ok(fs.existsSync(path.join(fresh.dir, 'features', '.gitkeep')), 'the placeholders stay');
});

test('patch: files outside the writable areas or the protected framework are refused even when new', () => {
  const proj = makeTempProject({ baseline: false });
  writeNewFiles(proj.dir, { 'support/evil.js': 'module.exports = 1;\n', 'features/Ok.feature': 'Feature: ok\n  Scenario: ok\n' });
  assert.throws(() => collectPatch({ repoRoot: proj.dir, allowedPrefixes: WRITABLE, outFile: path.join(proj.dir, 'p.patch') }), /Changes outside the writable areas: support\/evil\.js/);
});

test('meaningful change: placeholders, documents, blank lines and comments are not automation source', () => {
  const add = (file, lines) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
  assert.deepEqual(meaningfulAutomationFiles('diff --git a/features/.gitkeep b/features/.gitkeep\nnew file mode 100644\n'), []);
  assert.deepEqual(meaningfulAutomationFiles(add('features/NOTES.md', ['# notes', 'text'])), [], 'a document is not source');
  assert.deepEqual(meaningfulAutomationFiles(add('pages/A.js', ['// only a comment', '', '/* block */', ' * continued'])), []);
  assert.deepEqual(meaningfulAutomationFiles(add('features/A.feature', ['# a comment', ''])), []);
  assert.deepEqual(meaningfulAutomationFiles(add('pages/A.js', ['// c', 'class A {}'])), ['pages/A.js']);
  assert.deepEqual(meaningfulAutomationFiles(add('utils/Helper.js', ['module.exports = {};'])), ['utils/Helper.js']);
  assert.deepEqual(meaningfulAutomationFiles(add('docs/ai-qa/x.js', ['module.exports = {};'])), [], 'only the automation areas count');
});

// ================================================================== 5. branch origin and PR target
function pocProject() {
  const proj = makeTempProject({ baseline: false });
  proj.git('checkout', '-q', '-b', POC);
  return proj;
}

/** An exec that runs REAL git in the project but records (and does not perform) the network actions: push and gh. */
function recordingExec(proj, network) {
  return (file, args) => {
    if ((file === 'git' && args[0] === 'push') || file === 'gh') { network.push([file, ...args]); return file === 'gh' ? 'https://github.com/acme/onezae/pull/12\n' : ''; }
    return execFileSync(file, args, { cwd: proj.dir, encoding: 'utf8' });
  };
}

function eligibleRun(proj) {
  writeNewFiles(proj.dir);
  const outRoot = path.join(proj.dir, 'ai-qa-out');
  collectPatch({ repoRoot: proj.dir, allowedPrefixes: WRITABLE, outFile: path.join(outRoot, 'execution', 'final.patch') });
  proj.git('clean', '-fdq', '--', ...AUTOMATION_DIRS); // the publish job starts from a clean checkout of the tested commit
  const decision = { createPr: true, decision: 'COMMENT_AND_DRAFT_PR', prStatus: 'ELIGIBLE', primaryReason: { code: 'ELIGIBLE' }, patch: { files: Object.keys(NEW_FILES) } };
  return { outRoot, decision, plan: planPublish({ decision, issueNumber: 7, runId: '4242', outRoot, writablePaths: WRITABLE }) };
}

test('publish: the generated branch originates from the POC branch and the draft PR targets it (never main)', () => {
  const proj = pocProject();
  const { plan } = eligibleRun(proj);
  assert.equal(plan.create, true, plan.reasons.join());
  assert.equal(plan.branch, 'ai-qa/issue-7-4242');
  const network = [];
  const result = executePublish({ plan, issueNumber: 7, runId: '4242', repository: 'acme/onezae', baseBranch: POC, checkoutRef: POC, checkoutRefType: 'branch', checkoutSha: proj.sha, title: 'T', bodyFile: 'b.md', exec: recordingExec(proj, network) });
  assert.equal(result.prUrl, 'https://github.com/acme/onezae/pull/12');

  const pr = network.find(([file]) => file === 'gh');
  assert.deepEqual(pr.slice(0, 3), ['gh', 'pr', 'create']);
  assert.equal(pr[pr.indexOf('--base') + 1], POC, 'the draft PR targets the POC branch');
  assert.ok(pr.includes('--draft'));
  assert.ok(!pr.includes('main'), 'main appears nowhere in the PR command');
  assert.deepEqual(network.find(([file]) => file === 'git'), ['git', 'push', 'origin', 'HEAD:refs/heads/ai-qa/issue-7-4242'], 'only the generated branch is pushed');

  assert.equal(proj.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'ai-qa/issue-7-4242');
  assert.equal(proj.git('rev-parse', 'HEAD~1').trim(), proj.sha, 'the branch starts exactly at the tested POC commit');
  assert.equal(proj.git('rev-parse', POC).trim(), proj.sha, 'the POC branch itself is untouched');
  assert.deepEqual(proj.git('diff', '--name-only', 'HEAD~1', 'HEAD').split(/\r?\n/).filter(Boolean).sort(), Object.keys(NEW_FILES).sort(), 'the commit holds exactly the new automation files');
  assert.equal(proj.git('branch', '--list', 'main').trim(), '', 'no main branch was created or used');
});

test('publish: a base that is not the checked-out branch, a tag run, a moved commit or a bad name is refused before any git or GitHub action', () => {
  const proj = pocProject();
  const { plan } = eligibleRun(proj);
  const attempt = (overrides) => {
    const calls = [];
    assert.throws(() => executePublish({ plan, issueNumber: 7, runId: '4242', repository: 'acme/onezae', baseBranch: POC, checkoutRef: POC, checkoutRefType: 'branch', checkoutSha: proj.sha, title: 'T', bodyFile: 'b.md', exec: (...a) => { calls.push(a); return ''; }, ...overrides }), overrides.expect);
    return calls;
  };
  assert.deepEqual(attempt({ baseBranch: 'main', expect: /not the branch the code was checked out from/ }), [], 'a POC run can never open a PR against main');
  assert.deepEqual(attempt({ checkoutRef: 'main', expect: /not the branch the code was checked out from/ }), [], 'a main run can never target the POC branch');
  assert.deepEqual(attempt({ checkoutRefType: 'tag', expect: /not a branch/ }), []);
  assert.deepEqual(attempt({ baseBranch: 'a..b', checkoutRef: 'a..b', expect: /not a valid branch name/ }), []);
  assert.deepEqual(attempt({ baseBranch: '--upload-pack=x', checkoutRef: '--upload-pack=x', expect: /not a valid branch name/ }), []);
  assert.deepEqual(attempt({ baseBranch: undefined, expect: /not a valid branch name/ }), []);
  // Moved HEAD: the checkout is not the commit that was tested -> refuse after reading HEAD only, before configuring or branching.
  const calls = attempt({ checkoutSha: '0'.repeat(40), exec: (file, args) => { if (args[0] === 'rev-parse') return `${proj.sha}\n`; throw new Error(`unexpected ${file} ${args[0]}`); }, expect: /not the commit this workflow run tested/ });
  assert.deepEqual(calls, [], 'nothing was executed through the recording exec');
  assert.equal(proj.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), POC, 'no branch was created');
  assert.doesNotThrow(() => assertPublishRouting({ baseBranch: 'release/1.2', checkoutRef: 'release/1.2', checkoutRefType: 'branch' }));
  assert.doesNotThrow(() => assertPublishRouting({ baseBranch: 'main', checkoutRef: undefined }), 'the local dry-run path (no GitHub context) still works');
});

test('publish: a patch with no meaningful automation source never becomes a pull request (even if the decision said so)', () => {
  const proj = pocProject();
  const outRoot = path.join(proj.dir, 'ai-qa-out');
  fs.mkdirSync(path.join(outRoot, 'execution'), { recursive: true });
  fs.writeFileSync(path.join(outRoot, 'execution', 'final.patch'), 'diff --git a/pages/Todo.js b/pages/Todo.js\nnew file mode 100644\n--- /dev/null\n+++ b/pages/Todo.js\n@@ -0,0 +2 @@\n+// TODO\n+\n');
  const decision = { createPr: true, decision: 'COMMENT_AND_DRAFT_PR', prStatus: 'ELIGIBLE', primaryReason: { code: 'ELIGIBLE' }, patch: { files: ['pages/Todo.js'] } };
  const plan = planPublish({ decision, issueNumber: 7, runId: '4242', outRoot, writablePaths: WRITABLE });
  assert.equal(plan.create, false);
  assert.match(plan.reasons.join(), /no automation source with real content/);
  assert.deepEqual(executePublish({ plan, issueNumber: 7, runId: '4242', repository: 'a/b', baseBranch: POC, title: 'T', bodyFile: 'b.md', exec: () => { throw new Error('must not run'); } }), { prUrl: null, branch: null, actions: [] });
});

test('publish script: dry-run on a POC dispatch passes the GitHub-provided checkout context and refuses a main base', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'scripts', 'publish.js'), 'utf8');
  assert.match(source, /checkoutRef: process\.env\.GITHUB_REF_NAME, checkoutRefType: process\.env\.GITHUB_REF_TYPE, checkoutSha: process\.env\.GITHUB_SHA/);
});

// ================================================================== 6. workflow routing
test('workflow_dispatch: both workflows can be run on any branch, including the clean POC branch', () => {
  for (const name of ['ai-qa-workflow.yml', 'onezae-playwright.yml']) {
    const wf = workflow(name);
    const on = wf.on || wf[true];
    assert.ok('workflow_dispatch' in on, `${name} has workflow_dispatch`);
    assert.ok(!JSON.stringify(on.workflow_dispatch || {}).includes('branches'), `${name}: dispatch has no branch restriction`);
  }
  const ai = workflow('ai-qa-workflow.yml');
  assert.deepEqual(Object.keys(ai.on.workflow_dispatch.inputs).sort(), ['issue_number', 'stop_after']);
  assert.ok(!('push' in ai.on) && !('pull_request' in ai.on), 'the AI QA workflow never runs on push or pull requests');
  assert.deepEqual(workflow('onezae-playwright.yml').on.push.branches, ['**'], 'a push to the POC branch is covered by the existing workflow');
});

test('workflow routing: every job checks out the triggering ref, and the publisher\'s PR base is that same ref (not the default branch)', () => {
  const ai = workflow('ai-qa-workflow.yml');
  for (const [id, job] of Object.entries(ai.jobs)) {
    for (const step of job.steps || []) {
      if (/^actions\/checkout@/.test(step.uses || '')) assert.ok(!('ref' in (step.with || {})), `${id}: checkout must not pin another ref (it would break the branch routing)`);
    }
  }
  const publish = stepsOf(ai, 'publish-results').find((s) => /publish\.js/.test(s.run || ''));
  assert.equal(publish.env.BASE_BRANCH, '${{ github.ref_name }}');
  assert.match(publish.run, /--base "\$BASE_BRANCH"/);
  assert.ok(!/default_branch/.test(JSON.stringify(ai.jobs['publish-results'])), 'the publisher no longer derives its base from the default branch');
  assert.equal(ai.jobs['publish-results'].permissions.contents, 'write');
  assert.ok(!JSON.stringify(ai.jobs['publish-results']).includes('git push --force'));
});

test('empty baseline in onezae-playwright.yml: tests, availability check and result are NOT_EXECUTED, never PASS', () => {
  const wf = workflow('onezae-playwright.yml');
  const steps = stepsOf(wf, 'automation-tests');
  const index = (id) => steps.findIndex((s) => s.id === id);
  assert.ok(index('baseline') > steps.findIndex((s) => /test:dry-run/.test(s.run || '')), 'the dry run still validates the configuration first');
  assert.ok(index('baseline') < index('availability') && index('availability') < index('run-tests'));
  for (const id of ['availability', 'run-tests']) assert.equal(steps[index(id)].if, "steps.baseline.outputs.has_automation == 'true'", `${id} runs only when automation exists`);
  assert.equal(wf.jobs['automation-tests'].outputs.automation_baseline, '${{ steps.baseline.outputs.has_automation }}');

  // The real detection script in a real shell, against an empty and a populated features/ directory.
  const detect = (populate) => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'features'));
    fs.writeFileSync(path.join(dir, 'features', '.gitkeep'), '');
    if (populate) fs.writeFileSync(path.join(dir, 'features', 'A.feature'), 'Feature: a\n');
    const output = path.join(dir, 'out.txt');
    fs.writeFileSync(output, '');
    const r = spawnSync('bash', ['-c', steps[index('baseline')].run], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output } });
    return { r, output: fs.readFileSync(output, 'utf8') };
  };
  const empty = detect(false);
  assert.equal(empty.r.status, 0, empty.r.stderr);
  assert.match(empty.output, /has_automation=false/);
  assert.match(empty.r.stdout, /::warning title=NOT_EXECUTED::.*not a passing result/);
  const filled = detect(true);
  assert.match(filled.output, /feature_files=1/);
  assert.match(filled.output, /has_automation=true/);

  // The published report says NOT EXECUTED and the summary never prints a pass-like result for the empty baseline.
  const publishStep = steps[index('publish-report')];
  assert.match(publishStep.run, /NOT EXECUTED: the repository has no application automation yet/);
  assert.equal(publishStep.env.HAS_AUTOMATION, '${{ steps.baseline.outputs.has_automation }}');
  const summary = steps.find((s) => /Application automation baseline/.test(s.run || ''));
  assert.match(summary.run, /NOT_EXECUTED \(no application automation exists; the application was NOT tested\)/);
  const deploy = stepsOf(wf, 'deploy-report').find((s) => /HTML Report URL/.test(s.run || ''));
  assert.match(deploy.run, /NOT_EXECUTED \(no application automation\)/);
});

test('empty baseline: the sanitised report published for a run without tests is a NOT EXECUTED placeholder, never a result', () => {
  const { dir } = makeTempProject({ baseline: false }); // the script works inside ITS repository root, so run the project's own copy
  const r = spawnSync(process.execPath, [path.join(dir, '.github', 'scripts', 'report-safety.js'), 'publish', '--report', 'reports/cucumber-report.json', '--stage', 'sanitized', '--site', '_site', '--note', 'NOT EXECUTED: the repository has no application automation yet (features/ is empty), so no application test was run and nothing was verified.'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no report \(placeholder page\)/);
  const page = fs.readFileSync(path.join(dir, '_site', 'index.html'), 'utf8');
  assert.match(page, /NOT EXECUTED/);
  assert.ok(!/\b(?:passed|PASS)\b/i.test(page), 'the placeholder contains no pass wording');
});

// ================================================================== 7. credentials and sensitive content
test('credentials: ordinary module testing needs only the Admin login; no module-specific secret exists', () => {
  const ai = JSON.stringify(workflow('ai-qa-workflow.yml'));
  const secrets = new Set([...ai.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]));
  const mandatory = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_BASE_URL'];
  const claude = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];
  const optional = ['QA_RIDER_PHONE', 'QA_DRIVER_PHONE', 'QA_SYNTHETIC_CUSTOMER_NAME', 'QA_SYNTHETIC_CUSTOMER_ID'];
  assert.deepEqual([...secrets].sort(), [...mandatory, ...claude, ...optional].sort(), 'exactly the known secrets; nothing per module');
  // Optional ones only reach the manual agent / quarantine / validator / scoped run: the job-level conditions never require them.
  const registry = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
  assert.ok(!JSON.stringify(registry).match(/secret|password|credential|token/i), 'the registry carries no credential');
  const { ALLOWED_ENV } = require('../lib/patch-gate');
  for (const name of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'BASE_URL', 'ADMIN_LANDING_PATH']) assert.ok(ALLOWED_ENV.test(name), `generated automation may read ${name}`);
  for (const name of ['QA_CUSTOMER_EMAIL', 'QA_RIDER_OTP', 'QA_SYNTHETIC_CUSTOMER_NAME', 'ANTHROPIC_API_KEY']) assert.ok(!ALLOWED_ENV.test(name), `generated automation may NOT read ${name}`);
});

test('sensitive content: copied Claude settings and regression fixtures contain no secret, token, cookie, e-mail or real URL', () => {
  const files = [];
  const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else files.push(full); } };
  walk(path.join(REPO_ROOT, 'ai-qa', 'claude'));
  walk(path.join(REPO_ROOT, 'ai-qa', 'tests', 'fixtures', 'regression'));
  files.push(path.join(REPO_ROOT, '.claude', 'settings.json'));
  const { findSensitive } = require('../lib/sanitize');
  const secretLike = /(?:sk-ant-|ghp_|gho_|github_pat_|xox[bap]-|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|bearer\s+[A-Za-z0-9._-]{12,}|"(?:password|token|apiKey|api_key|secret|cookie)"\s*:\s*"[^"]{4,})/i;
  assert.ok(files.length >= 7);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!secretLike.test(text), `${path.relative(REPO_ROOT, file)} contains secret-like content`);
    const found = findSensitive(text, { checkEmails: true, checkPhones: false }).map((f) => f.type || f.rule || String(f));
    assert.deepEqual(found, [], `${path.relative(REPO_ROOT, file)} contains sensitive data (${found.join()})`);
    assert.ok(!/https?:\/\/(?!(?:[\w.-]*\.)?(?:example\.(?:com|org|test|invalid)|json\.schemastore\.org|claude\.com|github\.com)\b)/i.test(text.replace(/\$schema[^\n]*/g, '')), `${path.relative(REPO_ROOT, file)} contains a non-placeholder URL`);
  }
  const settings = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8').replace(/\s+/g, '');
  assert.equal(settings, '{}', '.claude/settings.json is an empty object');
  const tracked = execFileSync('git', ['ls-files', '--', '.claude/settings.local.json', '.env', '.env.local'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  assert.equal(tracked, '', 'no local settings or environment file is tracked');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, '.env')) && !fs.existsSync(path.join(REPO_ROOT, '.claude', 'settings.local.json')), 'the local-only files were not copied into the clean worktree');
});

test('infrastructure: every file the framework and the workflows depend on is present in the clean worktree', () => {
  const required = [
    'cucumber.js', 'package.json', 'package-lock.json', 'CLAUDE.md', '.gitignore',
    'support/hooks.js', 'support/report.js', 'support/run-tests-with-report.js', 'support/syntheticData.js', 'support/testRecords.js',
    'utils/OnezaeApiClient.js', 'utils/DataGenerator.js', 'utils/Waiter.js', 'utils/actions.js', 'utils/scenarioContext.js',
    '.github/workflows/ai-qa-workflow.yml', '.github/workflows/onezae-playwright.yml', '.github/scripts/report-safety.js', '.github/ISSUE_TEMPLATE/ai-qa-task.yml',
    '.github/copilot-instructions.md', '.github/instruction.md', '.github/instructions/page-objects.instructions.md', '.github/instructions/step-definitions.instructions.md', '.github/instructions/features.instructions.md',
    '.github/skills/strict-automation-review/SKILL.md',
    '.claude/agents/manual-testing-agent.md', '.claude/agents/automation-generation-agent.md', '.claude/agents/review-agent.md',
    '.claude/skills/ai-qa-manual-testing/SKILL.md', '.claude/skills/ai-qa-artifacts/SKILL.md', '.claude/skills/ai-qa-review/SKILL.md',
    'ai-qa/config/modules.json', 'ai-qa/config/limits.json', 'ai-qa/hooks/browser-guard.js', 'ai-qa/browser-adapter/server.js',
    'ai-qa/lib/publish-decision.js', 'ai-qa/lib/patch-tools.js', 'ai-qa/lib/scoped-run.js', 'ai-qa/scripts/publish.js', 'ai-qa/scripts/run-scoped-tests.js',
    'ai-qa/claude/settings.manual.json', 'ai-qa/claude/settings.automation.json', 'ai-qa/claude/settings.review.json',
    'features/.gitkeep', 'pages/.gitkeep', 'step_definitions/.gitkeep'
  ];
  assert.deepEqual(required.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel))), []);
  // Every relative require() in the framework (support/ and utils/) resolves: a deleted application file must not leave a
  // dangling import behind (this is what broke support/hooks.js, which required the removed page objects).
  const dangling = [];
  for (const dir of ['support', 'utils']) {
    for (const file of fs.readdirSync(path.join(REPO_ROOT, dir)).filter((f) => f.endsWith('.js'))) {
      const full = path.join(REPO_ROOT, dir, file);
      for (const [, request] of fs.readFileSync(full, 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
        try { require.resolve(path.resolve(path.dirname(full), request)); } catch { dangling.push(`${dir}/${file} -> ${request}`); }
      }
    }
  }
  assert.deepEqual(dangling, []);
});
