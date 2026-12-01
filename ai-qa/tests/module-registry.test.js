'use strict';

/**
 * Regression tests for the "Login works, Customers is silently skipped" incident and for the generic,
 * registry-driven module support that replaced the Login-only behaviour.
 *
 * Root cause under test: ai-qa/config/modules.json registered ONLY Login, so every other module produced
 * validation.valid=false in job 1 (green job), which skipped every downstream job.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { buildIssueContext, applyResolution, resolveReferences, loadConfig, resolveModule, validateRegistry, moduleAutomation, parseIssueForm } = require('../lib/issue');
const { STATUS, oneLine } = require('../lib/validation-status');
const { buildVerdict, renderVerdictMarkdown, sanitizeVerdict } = require('../lib/issue-verdict');
const { renderComment } = require('../lib/comment');
const { resolveStatus } = require('../lib/status');
const { isDuplicate } = require('../lib/dedupe');
const { validateAutomationStage } = require('../lib/stage-validate');
const { collectPatch, verifyPatch } = require('../lib/patch-tools');
const { REPO_ROOT, readJson } = require('../lib/util');
const { buildSample, META } = require('./fixtures/sample-manual');
const { installAppBaseline } = require('./fixtures/temp-project');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-mod-'));
const run = (script, args, options = {}) => spawnSync(process.execPath, [path.join(REPO_ROOT, script), ...args], { encoding: 'utf8', cwd: REPO_ROOT, ...options });
const workflow = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
const jobs = workflow.jobs;
const template = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', 'ai-qa-task.yml'), 'utf8'));

const FORM = (overrides = {}) => {
  const f = {
    'Target module': 'Customers',
    'Feature description': 'Customers list for the admin role.',
    'Acceptance criteria': '- The Customers page lists customers.\n- Searching an unknown customer shows an empty state.',
    'Requirement document references': '_No response_',
    'Application flows': '1. Sign in as the QA admin.\n2. Open Customers from the side menu.\n3. Search for a customer.',
    'Application flow references': '_No response_',
    Environment: 'QA',
    'Testing scope': 'Customers list, read-only.',
    'Expected deliverables': '- Manual test cases\n- Automation coverage mapping',
    ...overrides
  };
  return Object.entries(f).filter(([, v]) => v !== null).map(([k, v]) => `### ${k}\n\n${v}\n`).join('\n');
};
const build = (body, extra = {}) => {
  const { config, limits } = loadConfig(REPO_ROOT);
  return buildIssueContext({ body, title: 'T', number: 5, author: 'octo', repository: 'acme/onezae', runId: '55', commitSha: 'abcdef1', config, limits, env: {}, repoRoot: REPO_ROOT, ...extra });
};
const parseCli = (bodyFile, extraArgs = [], env = {}) => {
  const out = tmp();
  const outputFile = path.join(out, 'github-output.txt');
  fs.writeFileSync(outputFile, '');
  const r = run('ai-qa/scripts/parse-issue.js', ['--body-file', bodyFile, '--number', '5', '--author', 'octocat', '--repository', 'acme/onezae', '--run-id', '9', '--sha', 'abcdef1', '--out-dir', path.join(out, 'issue'), '--skip-github', ...extraArgs], { env: { ...process.env, GITHUB_OUTPUT: outputFile, ...env } });
  const outputs = Object.fromEntries(fs.readFileSync(outputFile, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const ctxFile = path.join(out, 'issue', 'issue-context.json');
  return { r, outputs, ctx: fs.existsSync(ctxFile) ? readJson(ctxFile) : null, out };
};
const bodyFile = (text) => { const f = path.join(tmp(), 'body.md'); fs.writeFileSync(f, text); return f; };

// ================================================================== 1. existing Login issue
test('1. the existing Login PoC issue is still ACCEPTED through the real parser script', () => {
  const { r, outputs, ctx } = parseCli(path.join(REPO_ROOT, 'ai-qa', 'poc', 'login-poc-issue-body.md'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(outputs.valid, 'true');
  assert.equal(outputs.status, 'ACCEPTED');
  assert.equal(outputs.module, 'Login');
  assert.equal(ctx.validation.valid, true, ctx.validation.errors.join());
  assert.equal(ctx.fields.acceptanceCriteria.length, 5);
  assert.equal(ctx.limits.maxScenarios, 5);
  assert.deepEqual(ctx.moduleConfig.featureFiles, ['features/AdminLogin.feature']);
  // The coverage status is derived from the checkout, never assumed: the clean POC baseline has no Login automation (NEW), a
  // checkout that already holds it reports EXISTING. Both are covered with hermetic baselines in clean-baseline.test.js.
  assert.equal(ctx.moduleAutomation.status, fs.existsSync(path.join(REPO_ROOT, 'features', 'AdminLogin.feature')) ? 'EXISTING' : 'NEW');
  assert.deepEqual(ctx.references.map((x) => x.status), ['RESOLVED', 'RESOLVED'], 'both Login documents resolve');
});

// ================================================================== 2. Customers
test('2. a Customers issue is ACCEPTED (inline requirements, no document references)', () => {
  const { r, outputs, ctx } = parseCli(bodyFile(FORM()));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(outputs.valid, 'true');
  assert.equal(outputs.status, 'ACCEPTED');
  assert.equal(outputs.module, 'Customers');
  assert.equal(ctx.meta.targetModule, 'Customers');
  assert.deepEqual(ctx.moduleConfig.featureFiles, ['features/Customers.feature']);
});

test('2b. THE INCIDENT: with the old Login-only registry the same Customers issue is UNSUPPORTED_MODULE (valid=false, green job, everything skipped)', () => {
  const loginOnly = loadConfig(REPO_ROOT);
  for (const name of Object.keys(loginOnly.config.modules)) if (name !== 'Login') delete loginOnly.config.modules[name];
  const ctx = build(FORM(), loginOnly);
  assert.equal(ctx.validation.valid, false);
  assert.equal(ctx.validation.status, STATUS.UNSUPPORTED_MODULE);
  assert.match(ctx.validation.errors[0], /Target module "Customers" is not a registered module \(enabled: Login\)/);
  // ...and the workflow consequence: `valid` is the only gate of every testing job.
  assert.match(String(jobs['environment-preflight'].if), /needs\.validate-issue\.outputs\.valid == 'true'/);
});

test('2c. a hand-written issue without the form headings is INVALID_REQUIREMENTS, not a silent skip', () => {
  const ctx = build('## Customers module QA\nAcceptance criteria:\n- list shows customers\nApplication flow:\n1. Login 2. Open Customers');
  assert.equal(ctx.validation.valid, false);
  assert.equal(ctx.validation.status, STATUS.INVALID_REQUIREMENTS);
  assert.ok(ctx.validation.errors.some((e) => /missing: targetModule/.test(e)));
  assert.equal(ctx.validation.errors.filter((e) => /Issue form field is missing/.test(e)).length, 6, 'every mandatory form field is reported');
});

// ================================================================== 3 / 4. inline requirements
test('3. inline acceptance criteria are supported and counted as a requirement source', () => {
  const ctx = build(FORM());
  assert.equal(ctx.validation.valid, true, ctx.validation.errors.join());
  assert.equal(ctx.fields.acceptanceCriteria.length, 2);
  assert.equal(ctx.requirementSources.inlineAcceptanceCriteria, 2);
  assert.equal(ctx.requirementSources.documentReferences, 0);
  assert.equal(build(FORM({ 'Acceptance criteria': '_No response_' })).validation.status, STATUS.INVALID_REQUIREMENTS, 'acceptance criteria stay mandatory');
});

test('4. inline application flows are a first-class field (and no longer dropped or rejected)', () => {
  const ctx = build(FORM());
  assert.match(ctx.fields.applicationFlows, /Open Customers from the side menu/);
  assert.equal(ctx.requirementSources.inlineApplicationFlows, true);
  assert.equal(parseIssueForm(FORM()).applicationFlows.split('\n').length, 3);
  // Older issues (the Login PoC) have no such section: it is optional.
  const without = build(FORM({ 'Application flows': null }));
  assert.equal(without.validation.valid, true);
  assert.equal(without.requirementSources.inlineApplicationFlows, false);
  // Flow text pasted into the *reference* field is not a reference: it is rejected with a precise reason (old behaviour: silently lost).
  const misplaced = build(FORM({ 'Application flow references': '1. Sign in\n2. Open Customers' }));
  assert.equal(misplaced.validation.valid, false);
  assert.equal(misplaced.validation.status, STATUS.INVALID_REQUIREMENTS);
  assert.match(misplaced.validation.errors.join(), /Reference not allowed/);
  // Unknown headings produce a warning naming the heading instead of vanishing.
  const unknown = build(FORM({ 'Business Flow': 'x' }));
  assert.ok(unknown.validation.warnings.some((w) => /Unrecognised section "Business Flow"/.test(w)));
});

// ================================================================== 5. document references
test('5. repository requirement documents are resolved, and inline + document requirements combine', () => {
  const body = FORM({ 'Target module': 'Login', 'Requirement document references': 'ai-qa/requirements/login-module.md', 'Application flow references': 'ai-qa/requirements/login-flow.md' });
  const { outputs, ctx } = parseCli(bodyFile(body));
  assert.equal(outputs.status, 'ACCEPTED');
  assert.equal(ctx.requirementSources.inlineAcceptanceCriteria, 2);
  assert.equal(ctx.requirementSources.inlineApplicationFlows, true);
  assert.equal(ctx.requirementSources.documentReferences, 2);
  assert.ok(ctx.references.every((x) => x.status === 'RESOLVED'));
});

// ================================================================== 6. missing / invalid references
test('6. a missing repository document is MISSING_REQUIREMENT_DOCUMENT; invalid paths are INVALID_REQUIREMENTS; external links only warn', () => {
  const missing = parseCli(bodyFile(FORM({ 'Requirement document references': 'ai-qa/requirements/customers-module.md' })));
  assert.equal(missing.outputs.valid, 'false');
  assert.equal(missing.outputs.status, 'MISSING_REQUIREMENT_DOCUMENT');
  assert.match(missing.ctx.validation.errors.join(), /Referenced document REF-001 could not be read/);
  assert.match(missing.r.stdout, /MISSING_REQUIREMENT_DOCUMENT/);

  const traversal = parseCli(bodyFile(FORM({ 'Requirement document references': '../../etc/passwd' })));
  assert.equal(traversal.outputs.status, 'INVALID_REQUIREMENTS');
  const outside = parseCli(bodyFile(FORM({ 'Requirement document references': 'src/secret.md' })));
  assert.equal(outside.outputs.status, 'INVALID_REQUIREMENTS');
  assert.match(outside.ctx.validation.errors.join(), /outside permitted reference roots/);

  const external = parseCli(bodyFile(FORM({ 'Requirement document references': 'https://example.org/spec' })));
  assert.equal(external.outputs.status, 'ACCEPTED', 'an external link is listed but never fetched; it does not block');
  assert.ok(external.ctx.validation.warnings.some((w) => /External reference/.test(w)));
});

test('6b. same-repository GitHub references that cannot be fetched block; a disabled fetch (offline tests) does not', () => {
  const ctx = build(FORM({ 'Requirement document references': 'https://github.com/acme/onezae/issues/99' }));
  assert.equal(ctx.validation.valid, true);
  const failing = applyResolution(JSON.parse(JSON.stringify(ctx)), resolveReferences({ references: ctx.references, repoRoot: REPO_ROOT, outDir: tmp(), maxChars: 100, fetchGithub: () => { throw new Error('HTTP 404'); } }));
  assert.equal(failing.validation.status, STATUS.MISSING_REQUIREMENT_DOCUMENT);
  const offline = applyResolution(JSON.parse(JSON.stringify(ctx)), resolveReferences({ references: ctx.references, repoRoot: REPO_ROOT, outDir: tmp(), maxChars: 100, fetchGithub: undefined }));
  assert.equal(offline.validation.valid, true);
  const served = applyResolution(JSON.parse(JSON.stringify(ctx)), resolveReferences({ references: ctx.references, repoRoot: REPO_ROOT, outDir: tmp(), maxChars: 100, fetchGithub: () => 'Customers requirements' }));
  assert.equal(served.validation.valid, true);
  assert.equal(served.requirementSources.documentReferences, 1);
});

// ================================================================== 7 / 8. existing vs new automation
test('7. modules that already have automation report EXISTING coverage (hermetic baseline, independent of the checkout)', () => {
  const root = tmp();
  installAppBaseline(root);
  const ctx = build(FORM({ 'Target module': 'Login' }), { repoRoot: root });
  assert.equal(ctx.validation.valid, true, `Login: ${ctx.validation.errors.join()}`);
  assert.equal(ctx.moduleAutomation.status, 'EXISTING');
  assert.deepEqual(ctx.moduleAutomation.missing.filter((p) => p.startsWith('features/')), [], 'Login feature file exists');
  // Registered modules whose files are not in that baseline are still NEW.
  for (const name of ['Dashboard', 'ActiveRides']) assert.equal(build(FORM({ 'Target module': name }), { repoRoot: root }).moduleAutomation.status, 'NEW', name);
});

test('8. modules without automation are accepted and report NEW automation with the files to create', () => {
  for (const name of ['Customers', 'Fleets', 'Payments', 'Reports', 'Promotions', 'Settings']) {
    const ctx = build(FORM({ 'Target module': name }));
    assert.equal(ctx.validation.valid, true, `${name}: ${ctx.validation.errors.join()}`);
    assert.equal(ctx.moduleAutomation.status, 'NEW', name);
    assert.ok(ctx.moduleAutomation.missing.some((p) => p.startsWith('features/')) && ctx.moduleAutomation.missing.some((p) => p.startsWith('pages/')) && ctx.moduleAutomation.missing.some((p) => p.startsWith('step_definitions/')), name);
  }
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'features'));
  fs.writeFileSync(path.join(dir, 'features', 'Customers.feature'), 'Feature: Customers\n');
  const partial = moduleAutomation(loadConfig(REPO_ROOT).config.modules.Customers, dir);
  assert.equal(partial.status, 'EXISTING', 'the feature file exists, so existing coverage is searched first');
  assert.deepEqual(partial.missing, ['pages/CustomersPage.js', 'step_definitions/Customers.steps.js'], 'but the missing page object and steps are still listed for creation');
});

test('8b. the automation stage accepts NEW coverage in the registered Customers feature file, and rejects any other feature file', () => {
  const repo = tmp();
  fs.mkdirSync(path.join(repo, 'features'));
  fs.writeFileSync(path.join(repo, 'features', 'Customers.feature'), '@Customers\nFeature: Customers\n  @CUST-001\n  Scenario: List customers\n    Given a step\n');
  fs.writeFileSync(path.join(repo, 'features', 'Other.feature'), '@Customers\nFeature: Other\n  @CUST-001\n  Scenario: List customers\n    Given a step\n');
  const customers = loadConfig(REPO_ROOT).config.modules.Customers;
  const check = (featureFile, mutate = () => {}) => {
    const manualDir = buildSample(tmp()); // mechanics only: the manual set is the Login sample
    const dir = tmp();
    const cov = [1, 2, 3, 4, 5].map((n) => ({ testCaseId: `MTC-LOGIN-00${n}`, requirementIds: [`REQ-LOGIN-00${n}`], status: 'NEW', featureFile, scenarioName: 'List customers', tags: ['@CUST-001'], rationale: 'No existing scenario covers it.' }));
    const result = { meta: META, decision: 'NEW_AUTOMATION', coverage: cov, filesChanged: [{ path: featureFile, action: 'created', reason: 'New module feature file' }], executionTags: ['@CUST-001'], executionPaths: [featureFile], duplicateFindings: [], preExistingViolations: [] };
    const matrix = { meta: META, stage: 'automation', rows: cov.map((c) => ({ requirementId: c.requirementIds[0], acceptanceCriterionIds: [`AC-LOGIN-00${c.testCaseId.slice(-1)}-1`], testCaseId: c.testCaseId, manualStatus: c.testCaseId.endsWith('5') ? 'FAIL' : 'PASS', defectIds: c.testCaseId.endsWith('5') ? ['DEF-001'] : [], automation: { status: 'NEW', featureFile, scenarioName: 'List customers', tags: ['@CUST-001'] } })) };
    const handoff = { meta: META, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', status: 'READY', summary: 's', outputs: ['automation-result.json'], openQuestions: [], blockers: [] };
    fs.writeFileSync(path.join(dir, 'automation-result.json'), JSON.stringify(result));
    fs.writeFileSync(path.join(dir, 'traceability-matrix.json'), JSON.stringify(matrix));
    fs.writeFileSync(path.join(dir, 'agent-handoff.json'), JSON.stringify(handoff));
    // The exported patch must exist and agree with filesChanged (a NEW_AUTOMATION decision without a patch is rejected).
    fs.writeFileSync(path.join(dir, 'automation.patch'), `diff --git a/${featureFile} b/${featureFile}
new file mode 100644
--- /dev/null
+++ b/${featureFile}
@@ -0,0 +1,2 @@
+@Customers
+Feature: Customers
`);
    mutate();
    return validateAutomationStage({ dir, manualDir, repoRoot: repo, runContext: { meta: META, moduleConfig: customers, writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'] } });
  };
  assert.deepEqual(check('features/Customers.feature').errors, []);
  assert.ok(check('features/Other.feature').errors.some((e) => /outside the module feature files/.test(e)));
});

test('8c. the patch gate lets the agent CREATE the feature file, page object and step definitions of a new module', () => {
  const dir = tmp();
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'qa@example.test');
  git('config', 'user.name', 'qa');
  fs.mkdirSync(path.join(dir, 'features'));
  fs.writeFileSync(path.join(dir, 'features', 'a.feature'), 'Feature: a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const customers = loadConfig(REPO_ROOT).config.modules.Customers;
  for (const rel of [...customers.featureFiles, ...customers.pageObjects, ...customers.stepDefinitions]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), rel.endsWith('.feature') ? 'Feature: Customers\n' : "'use strict';\nmodule.exports = {};\n");
  }
  const out = path.join(dir, 'x.patch');
  const prefixes = loadConfig(REPO_ROOT).config.writablePaths;
  const info = collectPatch({ repoRoot: dir, allowedPrefixes: prefixes, outFile: out });
  assert.deepEqual(info.files.map((f) => f.path).sort(), ['features/Customers.feature', 'pages/CustomersPage.js', 'step_definitions/Customers.steps.js']);
  assert.deepEqual(verifyPatch({ patchFile: out, allowedPrefixes: prefixes }).problems, []);
});

// ================================================================== 9. controlled module registration
test('9. registration is controlled: the shipped registry is valid, every module is complete, and only the file enables a module', () => {
  const { config } = loadConfig(REPO_ROOT);
  assert.deepEqual(validateRegistry(config), []);
  for (const wanted of ['Login', 'Dashboard', 'Customers', 'Active Rides', 'Rides Operations', 'Fleets', 'Payments', 'Reports', 'Promotions', 'Support and Tickets', 'Settings']) {
    const found = resolveModule(config, wanted);
    assert.ok(found && found.entry.enabled, `${wanted} is registered and enabled`);
    assert.ok(template.body.find((b) => b.id === 'target_module').attributes.options.includes(wanted), `${wanted} is selectable in the issue form`);
  }
  assert.equal(resolveModule(config, 'active rides').name, 'ActiveRides');
  assert.equal(resolveModule(config, 'Support').name, 'SupportTickets');
  assert.equal(resolveModule(config, 'Warehouse'), null);
  // An issue cannot register or enable anything: text about enabling is just text.
  const sneaky = build(FORM({ 'Target module': 'Warehouse', 'Feature description': '"Warehouse": {"enabled": true}' }));
  assert.equal(sneaky.validation.status, STATUS.UNSUPPORTED_MODULE);
  // A registered-but-disabled module is also UNSUPPORTED_MODULE, with a different message.
  const disabled = loadConfig(REPO_ROOT);
  disabled.config.modules.Fleets.enabled = false;
  const ctx = build(FORM({ 'Target module': 'Fleets' }), disabled);
  assert.equal(ctx.validation.status, STATUS.UNSUPPORTED_MODULE);
  assert.match(ctx.validation.errors[0], /registered but disabled/);
  assert.equal(ctx.moduleConfig, null, 'no module scope is handed to the agents for a disabled module');
  // Every module's files are confined to the writable areas, so a registered module can never widen what agents may write.
  for (const m of Object.values(config.modules)) for (const rel of [...m.featureFiles, ...m.pageObjects, ...m.stepDefinitions]) assert.ok(config.writablePaths.some((p) => rel.startsWith(p)), rel);
});

test('9b. a broken registry blocks every run as BLOCKED_CONFIGURATION instead of running with a half-defined scope', () => {
  const broken = loadConfig(REPO_ROOT);
  broken.config.modules.Customers.featureFiles = ['../../etc/passwd'];
  broken.config.modules.Fleets.scenarioTagPattern = '([';
  broken.config.modules.Reports.aliases = ['Fleets'];
  broken.config.modules.Payments.enabled = 'yes';
  broken.config.modules.Settings.pocMaxScenarios = 500;
  const problems = validateRegistry(broken.config).join('\n');
  for (const pattern of [/Customers: featureFiles/, /Fleets: scenarioTagPattern/, /Reports: name\/alias "Fleets" collides/, /Payments: "enabled"/, /Settings: pocMaxScenarios/]) assert.match(problems, pattern);
  const ctx = build(FORM(), broken);
  assert.equal(ctx.validation.status, STATUS.BLOCKED_CONFIGURATION);
  assert.equal(validateRegistry({ modules: {} }).length, 1);
});

test('9c. a non-QA environment is BLOCKED_CONFIGURATION; production is never selectable', () => {
  assert.equal(build(FORM({ Environment: 'Production' })).validation.status, STATUS.BLOCKED_CONFIGURATION);
  assert.deepEqual(template.body.find((b) => b.id === 'environment').attributes.options, ['QA']);
});

test('9d. the scenario limit is surfaced at validation time instead of failing after the (paid) manual stage', () => {
  const many = build(FORM({ 'Acceptance criteria': Array.from({ length: 8 }, (_, i) => `- Criterion ${i + 1}`).join('\n') }));
  assert.equal(many.validation.valid, true);
  assert.ok(many.validation.warnings.some((w) => /8 acceptance criteria exceed the 5-scenario limit/.test(w)));
});

// ================================================================== diagnostics: every status
const CTX_OK = () => build(FORM());
test('diagnostics: each failure has its own status, reason and guidance; only ACCEPTED means testing started', () => {
  const v = (input) => buildVerdict({ issueNumber: 5, trigger: 'issues.opened', authorized: 'true', duplicate: 'false', fetchOk: 'true', ...input });
  const accepted = v({ issueContext: CTX_OK() });
  assert.equal(accepted.status, STATUS.ACCEPTED);
  assert.equal(accepted.accepted, true);

  const loginOnly = loadConfig(REPO_ROOT);
  for (const name of Object.keys(loginOnly.config.modules)) if (name !== 'Login') delete loginOnly.config.modules[name];
  const unsupported = v({ issueContext: build(FORM(), loginOnly) });
  assert.equal(unsupported.status, STATUS.UNSUPPORTED_MODULE);
  assert.equal(unsupported.accepted, false);
  assert.match(unsupported.reason, /Customers/);
  assert.match(unsupported.guidance, /modules\.json/);

  assert.equal(v({ issueContext: build('nothing useful') }).status, STATUS.INVALID_REQUIREMENTS);
  const missing = build(FORM({ 'Requirement document references': 'docs/ai-qa/nope.md' }));
  const resolved = applyResolution(missing, resolveReferences({ references: missing.references, repoRoot: REPO_ROOT, outDir: tmp(), maxChars: 100 }));
  assert.equal(v({ issueContext: resolved }).status, STATUS.MISSING_REQUIREMENT_DOCUMENT);

  const duplicate = v({ duplicate: 'true', fetchOk: '', issueContext: null });
  assert.equal(duplicate.status, STATUS.DUPLICATE);
  assert.equal(duplicate.commentPublished, false);
  const unauthorized = v({ authorized: 'false', authReason: 'actor repository permission is "read" (need write, maintain or admin)', issueContext: null });
  assert.equal(unauthorized.status, STATUS.UNAUTHORIZED);
  assert.equal(unauthorized.commentPublished, false);
  assert.match(unauthorized.reason, /permission/);

  const notOpen = v({ fetchOk: 'false', fetchReason: 'the issue is not open', issueContext: null });
  assert.equal(notOpen.status, STATUS.BLOCKED_CONFIGURATION);
  assert.equal(notOpen.reason, 'the issue is not open');
  assert.equal(v({ issueContext: null }).status, STATUS.BLOCKED_CONFIGURATION, 'a parser that produced nothing is never "accepted"');
  assert.equal(v({ authorized: '', duplicate: 'true', issueContext: null }).status, STATUS.UNAUTHORIZED, 'authorisation is judged before de-duplication');
});

test('diagnostics: the verdict script writes the artifact, job summary, annotation and outputs; it never fails the job', () => {
  const out = tmp();
  const summary = path.join(out, 'summary.md');
  const outputs = path.join(out, 'out.txt');
  const issueDir = path.join(out, 'issue');
  fs.mkdirSync(issueDir);
  const loginOnly = loadConfig(REPO_ROOT);
  for (const name of Object.keys(loginOnly.config.modules)) if (name !== 'Login') delete loginOnly.config.modules[name];
  fs.writeFileSync(path.join(issueDir, 'issue-context.json'), JSON.stringify(build(FORM(), loginOnly)));
  const r = run('ai-qa/scripts/issue-verdict.js', [], {
    env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: outputs, AI_QA_ISSUE_NUMBER: '5', AI_QA_TRIGGER: 'issues.opened', AI_QA_AUTHORIZED: 'true', AI_QA_DUPLICATE: 'false', AI_QA_FETCH_OK: 'true', AI_QA_ISSUE_CONTEXT: path.join(issueDir, 'issue-context.json'), AI_QA_VALIDATION_OUT: path.join(out, 'validation') }
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ISSUE VALIDATION: UNSUPPORTED_MODULE \(NO testing was started\)/);
  assert.match(r.stdout, /::error::Issue #5 UNSUPPORTED_MODULE:/);
  assert.match(fs.readFileSync(outputs, 'utf8'), /status=UNSUPPORTED_MODULE\naccepted=false/);
  const md = fs.readFileSync(summary, 'utf8');
  assert.match(md, /Issue validation: UNSUPPORTED_MODULE/);
  assert.match(md, /this run did not test anything/);
  assert.match(md, /modules\.json/);
  const artifact = readJson(path.join(out, 'validation', 'issue-validation.json'));
  assert.equal(artifact.status, 'UNSUPPORTED_MODULE');
  assert.equal(artifact.accepted, false);
  assert.equal(artifact.commentPublished, true);
});

test('diagnostics: hostile issue text cannot inject workflow commands or Markdown into logs, summary or comment', () => {
  const hostile = 'Evil\n::error::pwned\n::set-env name=X::1 | [click](https://evil.example)';
  const ctx = build(FORM({ 'Target module': hostile }));
  assert.equal(ctx.validation.status, STATUS.UNSUPPORTED_MODULE);
  const verdict = buildVerdict({ issueNumber: 5, trigger: 'issues.opened', authorized: 'true', duplicate: 'false', fetchOk: 'true', issueContext: ctx });
  for (const text of [verdict.reason, ...verdict.findings.map((f) => f.message)]) {
    assert.ok(!/[\r\n]/.test(text), 'one line');
    assert.ok(!/(^|\s)::[a-z-]+::/.test(text), `no workflow command in: ${text}`);
  }
  assert.equal(oneLine('a\n::error::b'), 'a : :error: :b');
  // Tampered artifact: unknown status and Markdown/links are neutralised before they reach the comment.
  assert.equal(sanitizeVerdict({ status: 'TOTALLY_FINE', findings: [], warnings: [] }), null);
  const tampered = sanitizeVerdict({ status: 'ACCEPTED', issueNumber: 5, reason: 'ok\n::error::x', findings: [], warnings: ['w\n::warning::y'], module: 'M\n::q::' });
  assert.ok(!/[\r\n]/.test(tampered.reason + tampered.module + tampered.warnings[0]));
});

test('diagnostics: the issue comment leads with the verdict and a rejected issue is never shown as PASSED', () => {
  const out = tmp();
  fs.mkdirSync(path.join(out, 'validation'), { recursive: true });
  const loginOnly = loadConfig(REPO_ROOT);
  for (const name of Object.keys(loginOnly.config.modules)) if (name !== 'Login') delete loginOnly.config.modules[name];
  const verdict = buildVerdict({ issueNumber: 5, trigger: 'issues.opened', authorized: 'true', duplicate: 'false', fetchOk: 'true', issueContext: build(FORM(), loginOnly) });
  fs.writeFileSync(path.join(out, 'validation', 'issue-validation.json'), JSON.stringify(verdict));
  const needs = { 'validate-issue': { result: 'success', outputs: { valid: 'false', status: 'UNSUPPORTED_MODULE', module: 'Customers' } } };
  const body = renderComment({ issueNumber: 5, runId: '100', repository: 'acme/onezae', needs, outRoot: out });
  assert.ok(body.indexOf('Issue validation: UNSUPPORTED_MODULE') > 0 && body.indexOf('Issue validation') < body.indexOf('### Workflow status'));
  assert.match(body, /this run did not test anything/);
  assert.match(body, /\| Issue validation & authorisation \| 🚫 INVALID \|/);
  assert.match(body, /\| Environment preflight \| ⛔ BLOCKED \|/);
  assert.equal(resolveStatus('validate-issue', { 'validate-issue': { result: 'success', outputs: { status: 'ACCEPTED', valid: 'true' } } }), 'PASSED');
  assert.equal(resolveStatus('validate-issue', { 'validate-issue': { result: 'success', outputs: { status: 'INVALID_REQUIREMENTS', valid: 'false' } } }), 'INVALID');
});

// ================================================================== 10 / 11 / 12 / 13. workflow behaviour
test('10. automatic issue-triggered execution: opened or labelled with ai-qa starts job 1 (module-independent)', () => {
  assert.deepEqual(workflow.on.issues.types, ['opened', 'labeled']);
  const gate = String(jobs['validate-issue'].if);
  assert.match(gate, /github\.event\.action == 'opened' && contains\(github\.event\.issue\.labels\.\*\.name, 'ai-qa'\)/);
  assert.match(gate, /github\.event\.action == 'labeled' && github\.event\.label\.name == 'ai-qa'/);
  assert.ok(!/Login|Customers|targetModule/i.test(gate), 'the trigger gate does not mention any module');
  assert.ok(!/Login|Customers/.test(JSON.stringify(jobs).replace(/ai-qa\/requirements\/login/g, '')), 'no job hard-codes a module');
});

test('11. manual workflow_dispatch: any open issue number, no label needed, never deduplicated, same validation', () => {
  assert.ok(workflow.on.workflow_dispatch.inputs.issue_number.required);
  assert.match(String(jobs['validate-issue'].if), /github\.event_name == 'workflow_dispatch'/);
  const fetchStep = jobs['validate-issue'].steps.find((s) => s.id === 'fetch');
  assert.match(fetchStep.env.AI_QA_REQUIRE_LABEL, /github\.event_name == 'issues' && 'ai-qa' \|\| ''/);
  const verdictStep = jobs['validate-issue'].steps.find((s) => s.id === 'verdict');
  assert.match(verdictStep.env.AI_QA_TRIGGER, /workflow_dispatch/);
  assert.equal(jobs['validate-issue'].steps.find((s) => s.id === 'dedupe').if.includes("github.event_name == 'issues'"), true);
});

test('12. intentional reruns: a dispatch run, a later re-label and a skipped/cancelled earlier run are never duplicates', () => {
  const now = '2026-01-01T10:00:30Z';
  const base = { id: 100, status: 'completed', conclusion: 'success', created_at: '2026-01-01T10:00:00Z', display_title: 'AI QA · issue #5 (opened)' };
  const ask = (runs) => isDuplicate({ runs, currentRunId: 101, currentCreatedAt: now, issueNumber: 5 });
  assert.equal(ask([base]), true, 'opened + labeled fired together: the second is the duplicate');
  assert.equal(ask([{ ...base, display_title: 'AI QA · issue #5 (dispatch)' }]), false, 'a manual run never blocks the next');
  assert.equal(ask([{ ...base, created_at: '2026-01-01T09:00:00Z' }]), false, 'a re-label after the window is a real re-run');
  assert.equal(ask([{ ...base, conclusion: 'skipped' }]), false);
  assert.equal(ask([{ ...base, conclusion: 'cancelled' }]), false);
  // The dedupe step can never be the reason testing is skipped for a dispatch run: it only runs for `issues` events.
  assert.match(jobs['validate-issue'].steps.find((s) => s.id === 'dedupe').if, /github\.event_name == 'issues'/);
  // A duplicate is reported as DUPLICATE (not as a mysterious skip).
  assert.equal(buildVerdict({ issueNumber: 5, authorized: 'true', duplicate: 'true' }).status, STATUS.DUPLICATE);
});

test('13. downstream job conditions: only an ACCEPTED issue reaches testing; the verdict is always reported; publish needs only authorisation', () => {
  const j1 = jobs['validate-issue'];
  assert.match(String(j1.outputs.valid), /steps\.parse\.outputs\.valid/);
  assert.match(String(j1.outputs.status), /steps\.verdict\.outputs\.status/);
  assert.match(String(j1.outputs.authorized), /dedupe\.outputs\.duplicate != 'true'/);
  for (const id of ['environment-preflight', 'claude-connectivity', 'manual-testing-agent', 'validate-manual-artifacts']) {
    assert.match(String(jobs[id].if), /needs\.validate-issue\.outputs\.valid == 'true'/, `${id} requires an accepted issue`);
  }
  for (const id of ['browser-connectivity', 'automation-generation-agent', 'automation-execution', 'review-agent']) {
    assert.ok(String(jobs[id].if).includes('outputs.ok') || String(jobs[id].if).includes('outputs.valid'), `${id} is gated on an upstream output`);
  }
  const verdictStep = j1.steps.find((s) => s.id === 'verdict');
  assert.match(String(verdictStep.if), /always\(\)/);
  const names = j1.steps.map((s) => s.id);
  assert.ok(names.indexOf('verdict') > names.indexOf('parse'), 'the verdict is computed after parsing');
  const upload = j1.steps.find((s) => s.name === 'Upload the validation verdict');
  assert.equal(upload.with.name, 'ai-qa-issue-validation');
  assert.match(String(upload.if), /always\(\)/);
  assert.match(String(jobs['publish-results'].if), /always\(\) && needs\.validate-issue\.outputs\.authorized == 'true'/);
  assert.ok(jobs['publish-results'].steps.some((s) => s.with && s.with.name === 'ai-qa-issue-validation'), 'publish reads the verdict');
  // No secret reaches job 1 or the verdict step.
  assert.ok(!/secrets\./.test(JSON.stringify(j1)), 'job 1 still sees no secrets');
});

test('template: the issue form offers every registered module and an inline application-flows field', () => {
  const ids = template.body.map((b) => b.id).filter(Boolean);
  assert.ok(ids.includes('application_flows') && ids.includes('flow_references') && ids.includes('requirement_references'));
  assert.equal(template.body.find((b) => b.id === 'application_flows').validations.required, false);
  const { config } = loadConfig(REPO_ROOT);
  const options = template.body.find((b) => b.id === 'target_module').attributes.options;
  for (const [name, m] of Object.entries(config.modules)) if (m.enabled) assert.ok(options.some((o) => resolveModule(config, o)?.name === name), `${name} can be selected`);
  for (const option of options) assert.ok(resolveModule(config, option), `${option} resolves to a registered module`);
});

test('8d. Customers execution is confined to the registered Customers feature files and requires explicit scenario tags', () => {
  const { buildCucumberArgs } = require('../lib/scoped-run');
  const customers = loadConfig(REPO_ROOT).config.modules.Customers;
  const args = buildCucumberArgs({ paths: customers.featureFiles, tags: ['@CUST-001', '@CUST-002'], allowedPaths: customers.featureFiles });
  assert.deepEqual(args.slice(0, 1 + customers.featureFiles.length), [path.join('support', 'run-tests-with-report.js'), ...customers.featureFiles]);
  assert.deepEqual(args.slice(-2), ['--tags', '@CUST-001 or @CUST-002']);
  for (const other of ['features/AdminLogin.feature', 'features/Dashboard.feature', 'features']) {
    assert.throws(() => buildCucumberArgs({ paths: [other], tags: ['@CUST-001'], allowedPaths: customers.featureFiles }), /not part of the target module/, other);
    assert.throws(() => buildCucumberArgs({ paths: [...customers.featureFiles, other], tags: ['@CUST-001'], allowedPaths: customers.featureFiles }), /not part of the target module/, other);
  }
  assert.throws(() => buildCucumberArgs({ paths: customers.featureFiles, tags: [], allowedPaths: customers.featureFiles }), /full suite is never run/);
});
