'use strict';

/**
 * Approved synthetic test data (support/syntheticData.js) and everything around it.
 *
 * Incident: Customers issue #5, run 46624801664. The generated CustomersPage.js read environment-based test data
 * (QA_SYNTHETIC_CUSTOMER_NAME) and the patch validator rejected it: "reads the environment wholesale (process.env or
 * process.env[...])". The validator is NOT relaxed. Approved data is reached only through a trusted interface that
 * generated code cannot modify, that cannot read arbitrary variables, that blocks (never passes/skips) scenarios whose
 * fixture is missing, and whose values are redacted from every outgoing artifact.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const YAML = require('yaml');

const syntheticData = require('../../support/syntheticData');
const { createSyntheticData, fixtureRequirementsFromTags, approvedVariableNames, SyntheticFixtureUnavailableError, APPROVED } = syntheticData;
const { verifyPatch, isProtectedPath } = require('../lib/patch-tools');
const { scanAddedLines } = require('../lib/patch-gate');
const { summarizeCucumberReport, classifyFailure } = require('../lib/classify');
const { executeWithCorrections, buildTestEnv } = require('../lib/scoped-run');
const { configuredSecrets, configuredSecretValues, SECRET_NAMES } = require('../lib/run-context');
const { redactText } = require('../lib/sanitize');
const { sanitizeDirectory } = require('../lib/quarantine');
const { preflightFixtures, scenariosWithTags } = require('../lib/synthetic-fixtures');
const { buildChildEnv } = require('../lib/claude-runner');
const { resolveStatus } = require('../lib/status');
const { makeTempProject } = require('./fixtures/temp-project');
const { REPO_ROOT } = require('../lib/util');

const WRITABLE = ['features/', 'pages/', 'step_definitions/', 'utils/'];
const NAME = 'Synthetic Customer Zeta';
const ID = 'SYN-CUST-90210';
const FULL_ENV = { QA_SYNTHETIC_CUSTOMER_NAME: NAME, QA_SYNTHETIC_CUSTOMER_ID: ID };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-syn-'));

const patchFor = (file, lines) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
const verify = (body, allowed = WRITABLE) => {
  const file = path.join(tmp(), 'p.patch');
  fs.writeFileSync(file, body);
  return verifyPatch({ patchFile: file, allowedPrefixes: allowed }).problems;
};
const throwsFixture = (fn) => { try { fn(); } catch (error) { return error; } return assert.fail('expected SYNTHETIC_FIXTURE_UNAVAILABLE'); };

// ------------------------------------------------------------------ 4/5/6: the approved interface
test('approved access: Customers name and id are returned only through the interface, case-insensitively', () => {
  const data = createSyntheticData({ env: FULL_ENV });
  assert.equal(data.get('customers', 'name'), NAME);
  assert.equal(data.get('Customers', 'ID'), ID);
  assert.deepEqual(data.require('customers', ['name', 'id']), { name: NAME, id: ID });
  assert.equal(data.has('customers', 'name'), true);
  assert.doesNotThrow(() => data.assertScenarioFixtures(['@CUST-002', '@synthetic-customers-name', '@synthetic-customers-id']));
  // values are trimmed; surrounding whitespace never reaches a locator or a typed field
  assert.equal(createSyntheticData({ env: { QA_SYNTHETIC_CUSTOMER_NAME: `  ${NAME}\t` } }).get('customers', 'name'), NAME);
});

test('the default export is bound to process.env (what generated page objects use) and reports availability without values', () => {
  const saved = { ...process.env };
  try {
    delete process.env.QA_SYNTHETIC_CUSTOMER_NAME;
    process.env.QA_SYNTHETIC_CUSTOMER_ID = ID;
    const bound = createSyntheticData();
    assert.equal(bound.has('customers', 'name'), false);
    assert.equal(bound.get('customers', 'id'), ID);
    const described = JSON.stringify(createSyntheticData({ env: FULL_ENV }).describe());
    assert.ok(!described.includes(NAME) && !described.includes(ID), 'describe() never returns a value');
    assert.deepEqual(JSON.parse(described).map((d) => [d.module, d.field, d.variable, d.available]), [['customers', 'name', 'QA_SYNTHETIC_CUSTOMER_NAME', true], ['customers', 'id', 'QA_SYNTHETIC_CUSTOMER_ID', true]]);
  } finally {
    process.env.QA_SYNTHETIC_CUSTOMER_ID = saved.QA_SYNTHETIC_CUSTOMER_ID;
    if (saved.QA_SYNTHETIC_CUSTOMER_ID === undefined) delete process.env.QA_SYNTHETIC_CUSTOMER_ID;
  }
});

// ------------------------------------------------------------------ 11/12/13: missing configuration => unavailable, never a substitute
test('missing, blank, malformed or oversized values are UNAVAILABLE: no default, no fallback, no value in the error', () => {
  const cases = [
    ['unset', {}],
    ['blank', { QA_SYNTHETIC_CUSTOMER_NAME: '   ' }],
    ['control characters', { QA_SYNTHETIC_CUSTOMER_NAME: 'Name\nInjected' }],
    ['too long', { QA_SYNTHETIC_CUSTOMER_NAME: 'x'.repeat(201) }]
  ];
  for (const [label, env] of cases) {
    const data = createSyntheticData({ env });
    const error = throwsFixture(() => data.get('customers', 'name'));
    assert.ok(error instanceof SyntheticFixtureUnavailableError, label);
    assert.equal(error.code, 'SYNTHETIC_FIXTURE_UNAVAILABLE');
    assert.match(error.message, /customers\.name \(QA_SYNTHETIC_CUSTOMER_NAME: /, label);
    assert.match(error.message, /BLOCKED; no substitute data is used/);
    assert.equal(data.has('customers', 'name'), false, label);
    assert.ok(!error.message.includes('Injected') && !error.message.includes('xxxxxxxx'), 'the error never echoes the value');
  }
  const partial = createSyntheticData({ env: { QA_SYNTHETIC_CUSTOMER_NAME: NAME } });
  const error = throwsFixture(() => partial.require('customers', ['name', 'id']));
  assert.deepEqual(error.fixtures.map((f) => f.field), ['id'], 'only the missing field is named');
  assert.ok(!error.message.includes(NAME));
});

test('a customer is never assumed to be synthetic: no discovery, no inference from a name that contains "QA", no real-record fallback', () => {
  // The only way to obtain a customer value is the exact approved variable. Look-alike variables and QA-ish values do nothing.
  const env = { QA_CUSTOMER_NAME: 'QA Real Customer', CUSTOMER_NAME: 'QA Tester', QA_SYNTHETIC_ORDER_NAME: 'Synthetic Order', QA_ADMIN_EMAIL: 'qa.admin@example.test' };
  const data = createSyntheticData({ env });
  throwsFixture(() => data.get('customers', 'name'));
  throwsFixture(() => data.assertScenarioFixtures(['@synthetic-customers-name']));
  const surface = Object.keys(syntheticData).sort();
  assert.deepEqual(surface, ['APPROVED', 'FIXTURE_TAG', 'SyntheticFixtureUnavailableError', 'approvedVariableNames', 'assertScenarioFixtures', 'createSyntheticData', 'describe', 'fixtureRequirementsFromTags', 'get', 'has', 'require'], 'the public surface offers no search, list-values, default or discovery function');
  assert.ok(!/first|any|find|search|list|default|fallback/i.test(surface.filter((n) => !['APPROVED', 'FIXTURE_TAG'].includes(n)).join(' ')));
});

// ------------------------------------------------------------------ 7/8: arbitrary and protected variables are unreachable
test('unauthorised access: unknown modules/fields, prototype keys and credential names cannot be read through the interface', () => {
  const env = { ...FULL_ENV, GITHUB_TOKEN: 'ghp_realtoken', ANTHROPIC_API_KEY: 'sk-ant-real', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-real', QA_ADMIN_PASSWORD: 'Hunter2-real', QA_SYNTHETIC_ORDER_ID: 'ORD-1', PATH: '/bin' };
  const data = createSyntheticData({ env });
  const attempts = [['customers', 'email'], ['customers', 'token'], ['orders', 'id'], ['github', 'token'], ['anthropic', 'api_key'], ['customers', '__proto__'], ['constructor', 'name'], ['__proto__', 'name'], ['customers', 'constructor'], ['', ''], [undefined, undefined], ['customers', 'name; GITHUB_TOKEN'], ['../customers', 'name'], ['QA_ADMIN_PASSWORD', 'x'], ['customers', 'QA_SYNTHETIC_CUSTOMER_NAME']];
  for (const [module, field] of attempts) {
    const error = throwsFixture(() => data.get(module, field));
    assert.match(error.message, /not an approved fixture/, `${module}.${field}`);
    for (const secret of ['ghp_realtoken', 'sk-ant-real', 'oauth-real', 'Hunter2-real', 'ORD-1']) assert.ok(!error.message.includes(secret));
    assert.equal(data.has(module, field), false);
  }
  // A tag naming an unapproved or malformed fixture blocks the scenario even though every variable is set.
  for (const tag of ['@synthetic-orders-id', '@synthetic-customers-token', '@synthetic-customers', '@SYNTHETIC-github-token', '@synthetic-customers-name-extra']) {
    throwsFixture(() => data.assertScenarioFixtures([tag]));
  }
});

test('registry invariants: only QA_SYNTHETIC_* data variables, never credential-like names; the registry cannot be mutated', () => {
  const names = approvedVariableNames();
  assert.deepEqual(names, ['QA_SYNTHETIC_CUSTOMER_NAME', 'QA_SYNTHETIC_CUSTOMER_ID']);
  for (const name of names) {
    assert.match(name, /^QA_SYNTHETIC_[A-Z0-9_]+$/);
    assert.ok(!/TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|COOKIE|AUTH/.test(name));
  }
  assert.ok(Object.isFrozen(APPROVED) && Object.isFrozen(APPROVED.customers));
  assert.throws(() => { APPROVED.customers.token = 'GITHUB_TOKEN'; }, TypeError, 'writes to the frozen registry fail in strict mode');
  // A registry entry naming anything else fails when the module loads.
  const source = fs.readFileSync(path.join(REPO_ROOT, 'support', 'syntheticData.js'), 'utf8');
  const load = (text) => { const m = new Module('x'); m.paths = module.paths; m._compile(text, path.join(REPO_ROOT, 'support', 'syntheticData.copy.js')); return m.exports; };
  for (const bad of ['GITHUB_TOKEN', 'QA_ADMIN_PASSWORD', 'QA_SYNTHETIC_API_KEY', 'ANTHROPIC_API_KEY']) {
    assert.throws(() => load(source.replace("name: 'QA_SYNTHETIC_CUSTOMER_NAME'", `name: '${bad}'`)), /must map to a QA_SYNTHETIC_\* data variable/, bad);
  }
});

// ------------------------------------------------------------------ 15: reuse across modules
test('reuse across modules: a second module needs only a registry entry; tags, blocking and redaction work unchanged', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'support', 'syntheticData.js'), 'utf8');
  const extended = source.replace('customers: Object.freeze({', "activerides: Object.freeze({ rideid: 'QA_SYNTHETIC_RIDE_ID' }),\n  customers: Object.freeze({");
  assert.notEqual(extended, source);
  const m = new Module('x');
  m._compile(extended, path.join(REPO_ROOT, 'support', 'syntheticData.copy.js'));
  const data = m.exports.createSyntheticData({ env: { QA_SYNTHETIC_RIDE_ID: 'RIDE-777' } });
  assert.equal(data.get('activerides', 'rideid'), 'RIDE-777');
  throwsFixture(() => data.get('customers', 'name'));
  assert.doesNotThrow(() => data.assertScenarioFixtures(['@synthetic-activerides-rideid']));
  throwsFixture(() => createSyntheticData({ env: {} }).assertScenarioFixtures(['@synthetic-activerides-rideid']));
  assert.deepEqual(m.exports.approvedVariableNames(), ['QA_SYNTHETIC_RIDE_ID', 'QA_SYNTHETIC_CUSTOMER_NAME', 'QA_SYNTHETIC_CUSTOMER_ID'], 'new fields are protected automatically');
});

// ------------------------------------------------------------------ 1/2/3/9/13: the patch validator (NOT weakened) and protected files
test('patch validator: the incident pattern is still rejected, and so is every other environment access', () => {
  const page = (...body) => patchFor('pages/CustomersPage.js', ["'use strict';", 'class CustomersPage {', ...body, '}', 'module.exports = CustomersPage;']);
  const rejected = [
    ['dynamic read (the incident)', '  name() { const key = "QA_SYNTHETIC_CUSTOMER_NAME"; return process.env[key]; }', /reads the environment wholesale/],
    ['dynamic read through a helper', '  read(n) { return process.env[n]; }', /reads the environment wholesale/],
    ['destructuring', '  const { QA_SYNTHETIC_CUSTOMER_NAME } = process.env;', /reads the environment wholesale/],
    ['enumeration', '  names() { return Object.keys(process.env); }', /reads the environment wholesale/],
    ['spread', '  all() { return { ...process.env }; }', /reads the environment wholesale/],
    ['direct synthetic variable', '  name() { return process.env.QA_SYNTHETIC_CUSTOMER_NAME; }', /non-approved environment variable QA_SYNTHETIC_CUSTOMER_NAME|names a synthetic test-data variable directly/],
    ['synthetic name as a string', "  const key = 'QA_SYNTHETIC_CUSTOMER_ID';", /names a synthetic test-data variable directly/],
    ['github token', '  t() { return process.env.GITHUB_TOKEN; }', /non-approved environment variable GITHUB_TOKEN/],
    ['gh token', '  t() { return process.env.GH_TOKEN; }', /non-approved environment variable GH_TOKEN/],
    ['claude credential', '  k() { return process.env.ANTHROPIC_API_KEY; }', /non-approved environment variable ANTHROPIC_API_KEY/],
    ['claude oauth', '  k() { return process.env.CLAUDE_CODE_OAUTH_TOKEN; }', /non-approved environment variable CLAUDE_CODE_OAUTH_TOKEN/],
    ['unrelated app credential', '  k() { return process.env.QA_RIDER_PHONE; }', /non-approved environment variable QA_RIDER_PHONE/],
    ['dotenv', "  require('dotenv').config();", /touches an environment file/]
  ];
  for (const [label, line, expected] of rejected) {
    const problems = verify(page(line));
    assert.ok(problems.some((p) => expected.test(p)), `${label}: ${problems.join(' | ')}`);
  }
});

test('patch validator: a page object and step definitions that use the approved interface are accepted unchanged', () => {
  const pageObject = patchFor('pages/CustomersPage.js', [
    "'use strict';",
    "const syntheticData = require('../support/syntheticData');",
    '',
    'class CustomersPage {',
    '  constructor(page) {',
    '    this.page = page;',
    "    this.searchInput = page.getByPlaceholder('Search customers');",
    "    this.resultRows = page.getByRole('row');",
    '  }',
    '',
    '  async searchByApprovedName() {',
    "    await this.searchInput.fill(syntheticData.get('customers', 'name'));",
    '  }',
    '',
    '  async searchByApprovedId() {',
    "    const { id } = syntheticData.require('customers', ['id']);",
    '    await this.searchInput.fill(id);',
    '  }',
    '}',
    '',
    'module.exports = CustomersPage;'
  ]);
  const steps = patchFor('step_definitions/Customers.steps.js', ["const { When } = require('@cucumber/cucumber');", '', "When('the admin searches for the approved synthetic customer by name', async function () {", '  await this.customersPage.searchByApprovedName();', '});']);
  assert.deepEqual(verify(pageObject + steps), []);
  assert.deepEqual(scanAddedLines(pageObject), []);
});

test('protected configuration: no patch can modify the trusted interface, hooks or pipeline, even if a writable list were widened', () => {
  const widened = [...WRITABLE, 'support/', 'ai-qa/', '.github/'];
  const touch = (file, extra = '') => patchFor(file, ['// changed']).replace(/^new file mode 100644\n/m, extra || 'new file mode 100644\n');
  for (const file of ['support/syntheticData.js', 'support/hooks.js', 'Support/SyntheticData.js', 'SUPPORT/syntheticdata.js', './support/syntheticData.js', 'ai-qa/lib/patch-gate.js', '.github/workflows/ai-qa-workflow.yml', 'cucumber.js', 'package.json', 'CLAUDE.md', '.env', '.env.local']) {
    const problems = verify(touch(file), widened);
    assert.ok(problems.some((p) => /outside the writable areas \(protected trusted code\/configuration\)/.test(p)), `${file}: ${problems.join(' | ')}`);
    assert.equal(isProtectedPath(file), true, file);
  }
  const modify = 'diff --git a/support/syntheticData.js b/support/syntheticData.js\n--- a/support/syntheticData.js\n+++ b/support/syntheticData.js\n@@ -1 +1,2 @@\n \'use strict\';\n+// weakened\n';
  assert.ok(verify(modify, widened).length > 0, 'modifying the existing trusted file');
  assert.ok(verify('diff --git a/utils/x.js b/support/syntheticData.js\nrename from utils/x.js\nrename to support/syntheticData.js\n').some((p) => /rename\/copy is not permitted/.test(p)), 'renaming a file onto it');
  assert.ok(verify(patchFor('utils/../support/syntheticData.js', ['x'])).length > 0, 'path traversal');
  assert.ok(verify('diff --git a/support/syntheticData.js b/support/syntheticData.js\ndeleted file mode 100644\n--- a/support/syntheticData.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n', widened).length > 0, 'deleting it');
  for (const file of ['features/Customers.feature', 'pages/CustomersPage.js', 'step_definitions/Customers.steps.js', 'utils/DataGenerator.js']) assert.equal(isProtectedPath(file), false, `${file} stays writable`);
});

// ------------------------------------------------------------------ 10/11: fixture availability before dependent scenarios run
const FEATURE = [
  '@Customers',
  'Feature: Customers',
  '',
  '  @CUST-001',
  '  Scenario: Navigate to the customers page',
  '    Given the customers module is open',
  '',
  '  @CUST-002 @synthetic-customers-name',
  '  Scenario: Search customers by name',
  '    Given the customers module is open',
  '',
  '  @CUST-003 @synthetic-customers-id',
  '  Scenario: Search customers by ID',
  '    Given the customers module is open',
  '',
  '  @CUST-004 @synthetic-customers-name @synthetic-customers-id',
  '  Scenario: View customer details',
  '    Given the customers module is open',
  '',
  '  @CUST-006',
  '  Scenario: Validate the customers table',
  '    Given the customers module is open',
  ''
].join('\n');
const ALL_TAGS = ['@CUST-001', '@CUST-002', '@CUST-003', '@CUST-004', '@CUST-006'];

test('preflight: only the fixture-dependent scenarios are reported; navigation and table scenarios need nothing', () => {
  assert.deepEqual(scenariosWithTags(FEATURE).map((s) => [s.scenario, s.tags.includes('@Customers')]), [['Navigate to the customers page', true], ['Search customers by name', true], ['Search customers by ID', true], ['View customer details', true], ['Validate the customers table', true]]);
  const features = [{ file: 'features/Customers.feature', text: FEATURE }];
  const none = preflightFixtures({ features, executionTags: ALL_TAGS, env: {} });
  assert.deepEqual(none.blocked.map((b) => b.scenario), ['Search customers by name', 'Search customers by ID', 'View customer details']);
  assert.ok(none.notes.every((n) => /will be BLOCKED/.test(n) && n.length <= 500));
  const nameOnly = preflightFixtures({ features, executionTags: ALL_TAGS, env: { QA_SYNTHETIC_CUSTOMER_NAME: NAME } });
  assert.deepEqual(nameOnly.blocked.map((b) => b.scenario), ['Search customers by ID', 'View customer details']);
  assert.ok(!JSON.stringify(nameOnly).includes(NAME), 'the preflight reports names, never values');
  assert.deepEqual(preflightFixtures({ features, executionTags: ALL_TAGS, env: FULL_ENV }).blocked, []);
  assert.deepEqual(preflightFixtures({ features, executionTags: ['@CUST-001', '@CUST-006'], env: {} }).blocked, [], 'scenarios that do not run are not reported');
  assert.deepEqual(preflightFixtures({ features, executionTags: ['@Customers'], env: {} }).blocked.length, 3, 'a feature-level tag selects every scenario');
});

test('classification: a failing Before hook (hidden step) is a BLOCKED fixture scenario, not a silent skip', () => {
  const report = [{ elements: [
    { type: 'scenario', name: 'Search by name', tags: [{ name: '@CUST-002' }, { name: '@synthetic-customers-name' }], steps: [
      { keyword: 'Before', hidden: true, result: { status: 'failed', error_message: 'Error: SYNTHETIC_FIXTURE_UNAVAILABLE: customers.name (QA_SYNTHETIC_CUSTOMER_NAME: not provisioned). Scenario BLOCKED; no substitute data is used.\n    at World.<anonymous>' } },
      { keyword: 'Given ', name: 'the customers module is open', result: { status: 'skipped' } }] },
    { type: 'scenario', name: 'Navigate', tags: [{ name: '@CUST-001' }], steps: [{ keyword: 'Given ', name: 'the customers module is open', result: { status: 'passed' } }] }
  ] }];
  const s = summarizeCucumberReport(report);
  assert.deepEqual(s.totals, { scenarios: 2, passed: 1, failed: 0, undefined: 0, skipped: 0, blocked: 1 });
  assert.equal(s.unproven, 0);
  assert.equal(s.failures.length, 1);
  assert.deepEqual([s.failures[0].classification, s.failures[0].confidence, s.failures[0].step], ['FIXTURE_UNAVAILABLE', 'high', 'Before']);
  // An ordinary hook failure is now visible as well (it used to leave the visible steps 'skipped' and look harmless).
  const hook = summarizeCucumberReport([{ elements: [{ type: 'scenario', name: 'x', tags: [], steps: [{ keyword: 'Before', hidden: true, result: { status: 'failed', error_message: 'browserType.launch: Executable doesn\'t exist' } }, { keyword: 'Given ', name: 's', result: { status: 'skipped' } }] }] }]);
  assert.deepEqual([hook.totals.failed, hook.failures[0].classification], [1, 'INFRASTRUCTURE_ISSUE']);
  // The fixture rule wins over the generic "is not configured" TEST_DATA rule, and is never mistaken for a defect.
  assert.equal(classifyFailure({ message: 'SYNTHETIC_FIXTURE_UNAVAILABLE: customers.name (… is not configured)' }).classification, 'FIXTURE_UNAVAILABLE');
});

const stubRun = (report) => (async () => executeWithCorrections({ paths: ['features/Customers.feature'], tags: ALL_TAGS, allowedPaths: ['features/Customers.feature'], tagIndex: {}, maxCorrections: 2, corrector: async () => { throw new Error('a correction session must not start for blocked scenarios'); }, executionDir: tmp(), runner: () => ({ exitCode: 1, log: '', report }), saver: () => {} }))();
const blockedScenario = (tag) => ({ type: 'scenario', name: `needs ${tag}`, tags: [{ name: tag }], steps: [{ keyword: 'Before', hidden: true, result: { status: 'failed', error_message: 'SYNTHETIC_FIXTURE_UNAVAILABLE: customers.name (QA_SYNTHETIC_CUSTOMER_NAME: not provisioned)' } }, { keyword: 'Given ', name: 's', result: { status: 'skipped' } }] });
const passedScenario = (tag) => ({ type: 'scenario', name: `ok ${tag}`, tags: [{ name: tag }], steps: [{ keyword: 'Given ', name: 's', result: { status: 'passed' } }] });

test('scoped run: blocked fixtures give finalStatus BLOCKED (never PASSED, never silently skipped), with no correction session', async () => {
  const onlyBlocked = await stubRun([{ elements: [blockedScenario('@CUST-002'), blockedScenario('@CUST-003')] }]);
  assert.equal(onlyBlocked.finalStatus, 'BLOCKED');
  assert.equal(onlyBlocked.corrections.used, 0);
  assert.match(onlyBlocked.notes.join(' '), /2 scenario\(s\) BLOCKED/);
  assert.equal(onlyBlocked.attempts[0].totals.blocked, 2);
  const mixed = await stubRun([{ elements: [passedScenario('@CUST-001'), blockedScenario('@CUST-002')] }]);
  assert.equal(mixed.finalStatus, 'BLOCKED', 'the passing scenario does not hide the blocked one');
  const withDefect = await stubRun([{ elements: [blockedScenario('@CUST-002'), { type: 'scenario', name: 'broken', tags: [{ name: '@CUST-006' }], steps: [{ keyword: 'Then ', name: 'x', result: { status: 'failed', error_message: 'AssertionError: expected 3 to equal 4' } }] }] }]);
  assert.equal(withDefect.finalStatus, 'FAILED', 'a real failure is never downgraded to BLOCKED');
  const unproven = await stubRun([{ elements: [blockedScenario('@CUST-002'), { type: 'scenario', name: 'empty', tags: [{ name: '@CUST-006' }], steps: [] }] }]);
  assert.equal(unproven.finalStatus, 'ERROR', 'a zero-step scenario next to a blocked one is still not a pass');
});

test('status, publishing and comment treat BLOCKED execution as not passed: no draft PR, shown as BLOCKED', () => {
  assert.equal(resolveStatus('automation-execution', { 'automation-execution': { result: 'success', outputs: { status: 'BLOCKED' } } }), 'BLOCKED');
  assert.equal(resolveStatus('automation-execution', { 'automation-execution': { result: 'success', outputs: { status: 'PASSED' } } }), 'PASSED');
});

// ------------------------------------------------------------------ 14: no leakage
test('leak prevention: synthetic values are protected wherever they are configured and redacted from logs, summaries and artifacts', () => {
  for (const name of approvedVariableNames()) assert.ok(SECRET_NAMES.includes(name), `${name} is a protected secret name`);
  assert.deepEqual(configuredSecrets(FULL_ENV).map((s) => s.name), ['QA_SYNTHETIC_CUSTOMER_NAME', 'QA_SYNTHETIC_CUSTOMER_ID']);
  assert.deepEqual(configuredSecretValues({}), []);
  const text = `expected "${NAME}" in row for ${ID}`;
  const redacted = redactText(text, { secretValues: configuredSecretValues(FULL_ENV) });
  assert.ok(!redacted.includes(NAME) && !redacted.includes(ID), redacted);
  const report = [{ elements: [{ type: 'scenario', name: 'leaky', tags: [{ name: '@CUST-002' }], steps: [{ keyword: 'Then ', name: 'x', result: { status: 'failed', error_message: `AssertionError: expected ${NAME} to be visible` } }] }] }];
  assert.ok(!JSON.stringify(summarizeCucumberReport(report, { secretValues: configuredSecretValues(FULL_ENV) })).includes(NAME), 'redacted when the failure is summarised');
  // Whole-directory sanitiser (runs before every upload).
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'cucumber-report.json'), JSON.stringify(report));
  fs.writeFileSync(path.join(dir, 'log.txt'), text);
  sanitizeDirectory({ dir, secretValues: configuredSecrets(FULL_ENV) });
  for (const file of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, file), 'utf8').includes(NAME), `${file} is clean`);
});

test('credential isolation: Cucumber gets the synthetic data but no token; the Claude correction process gets neither', () => {
  const env = { ...FULL_ENV, GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'ghp_y', ANTHROPIC_API_KEY: 'sk-ant-x', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_AUTH_TOKEN: 't', ACTIONS_RUNTIME_TOKEN: 'a', QA_ADMIN_EMAIL: 'qa@example.test', PATH: '/bin' };
  const cucumberEnv = buildTestEnv(env);
  assert.equal(cucumberEnv.QA_SYNTHETIC_CUSTOMER_NAME, NAME);
  assert.equal(cucumberEnv.QA_SYNTHETIC_CUSTOMER_ID, ID);
  for (const denied of ['GITHUB_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ACTIONS_RUNTIME_TOKEN']) assert.equal(cucumberEnv[denied], undefined, denied);
  const claudeEnv = buildChildEnv(env, { forward: { ANTHROPIC_API_KEY: 'sk-ant-x' } });
  assert.equal(claudeEnv.QA_SYNTHETIC_CUSTOMER_NAME, undefined);
  assert.equal(claudeEnv.QA_SYNTHETIC_CUSTOMER_ID, undefined);
  assert.equal(claudeEnv.GITHUB_TOKEN, undefined);
});

test('workflow: the synthetic secrets reach only the scoped-execution run step and its sanitise step; no agent job, no variables', () => {
  const wf = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
  assert.ok(!/(?:vars|env)\.QA_SYNTHETIC/.test(JSON.stringify(wf)), 'never repository variables (they are not masked)');
  const holders = [];
  for (const [jobId, job] of Object.entries(wf.jobs)) {
    for (const key of Object.keys(job.env || {})) assert.ok(!/QA_SYNTHETIC/.test(key), `${jobId}: job-level env must not carry synthetic data`);
    for (const step of job.steps || []) {
      for (const [key, value] of Object.entries(step.env || {})) {
        if (!/QA_SYNTHETIC/.test(key)) continue;
        holders.push(`${jobId} / ${step.name}`);
        assert.equal(value, `\${{ secrets.${key} }}`, `${key} comes from a secret`);
      }
    }
  }
  // The scoped execution (job 8) and the review-correction loop (job 9b, which re-executes the corrected scenarios): the only two steps
  // that run generated code, plus their sanitise steps. No agent step ever holds them.
  assert.deepEqual(holders.sort(), [
    'automation-execution / Run the scoped scenarios', 'automation-execution / Run the scoped scenarios',
    'automation-execution / Sanitise before upload (redact secrets/PII, drop forbidden files)', 'automation-execution / Sanitise before upload (redact secrets/PII, drop forbidden files)',
    'review-correction / Run the review-driven correction loop', 'review-correction / Run the review-driven correction loop',
    'review-correction / Sanitise before upload (redact secrets/PII, drop forbidden files)', 'review-correction / Sanitise before upload (redact secrets/PII, drop forbidden files)'
  ].sort());
});

// ------------------------------------------------------------------ 10/11/12: real Cucumber run through the real hooks
const STEPS = [
  "const { Given, Then } = require('@cucumber/cucumber');",
  "Given('the customers module is open', async function () { this.opened = true; });",
  "Then('the page leaks the approved name', async function () { throw new Error(`AssertionError: expected ${process.env.QA_SYNTHETIC_CUSTOMER_NAME} to be visible`); });",
  ''
].join('\n');
const LEAK_FEATURE = `${FEATURE}\n  @CUST-005 @synthetic-customers-name\n  Scenario: A failing assertion that echoes the approved name\n    Given the customers module is open\n    Then the page leaks the approved name\n`;

test('real run through support/hooks.js: dependent scenarios are BLOCKED when the fixture is missing, and run when it is provisioned', { timeout: 300000 }, async () => {
  const proj = makeTempProject();
  fs.writeFileSync(path.join(proj.dir, 'features', 'Customers.feature'), LEAK_FEATURE);
  fs.writeFileSync(path.join(proj.dir, 'step_definitions', 'Customers.steps.js'), STEPS);
  const run = async (extraEnv, tags) => {
    const executionDir = tmp();
    const env = buildTestEnv({ ...process.env, QA_SYNTHETIC_CUSTOMER_NAME: undefined, QA_SYNTHETIC_CUSTOMER_ID: undefined, ...extraEnv, HEADLESS: 'true', CI: 'true' });
    const secretValues = configuredSecretValues(env);
    const result = await executeWithCorrections({ paths: ['features/Customers.feature'], tags, allowedPaths: ['features/Customers.feature'], tagIndex: {}, maxCorrections: 0, corrector: null, executionDir, env, secretValues, repoRoot: proj.dir });
    return { result, executionDir, env };
  };
  const names = (r) => r.result.attempts[0].failures.map((f) => f.scenario).sort();
  const noMedia = () => ['screenshots', 'videos'].forEach((d) => assert.ok(!fs.existsSync(path.join(proj.dir, d)) || fs.readdirSync(path.join(proj.dir, d)).filter((f) => f !== '.gitkeep').length === 0, `${d}: a blocked scenario opens no browser context`));

  // 1. No fixture provisioned: navigation and table scenarios pass; the three dependent scenarios are BLOCKED.
  const none = await run({}, ['@CUST-001', '@CUST-002', '@CUST-003', '@CUST-004', '@CUST-006']);
  assert.equal(none.result.finalStatus, 'BLOCKED', JSON.stringify(none.result.attempts[0].totals));
  assert.deepEqual(none.result.attempts[0].totals, { scenarios: 5, passed: 2, failed: 0, undefined: 0, skipped: 0, blocked: 3 });
  assert.deepEqual(names(none), ['Search customers by ID', 'Search customers by name', 'View customer details']);
  assert.ok(none.result.attempts[0].failures.every((f) => f.classification === 'FIXTURE_UNAVAILABLE' && f.confidence === 'high'));
  assert.match(none.result.attempts[0].failures[0].message, /SYNTHETIC_FIXTURE_UNAVAILABLE: customers\./);
  noMedia();

  // 2. Only the name is provisioned: search-by-name runs; search-by-ID and details stay BLOCKED (each fixture is checked).
  const nameOnly = await run({ QA_SYNTHETIC_CUSTOMER_NAME: NAME }, ['@CUST-002', '@CUST-003', '@CUST-004']);
  assert.equal(nameOnly.result.finalStatus, 'BLOCKED');
  assert.deepEqual(names(nameOnly), ['Search customers by ID', 'View customer details']);
  assert.equal(nameOnly.result.attempts[0].totals.passed, 1);
  assert.ok(!JSON.stringify(nameOnly.result).includes(NAME));

  // 3. Fully provisioned: everything runs. A failing step that echoes the approved name is reported without the value.
  const full = await run(FULL_ENV, ['@CUST-001', '@CUST-002', '@CUST-003', '@CUST-004', '@CUST-005', '@CUST-006']);
  assert.equal(full.result.finalStatus, 'FAILED', 'a real failure is FAILED, not BLOCKED');
  assert.deepEqual(names(full), ['A failing assertion that echoes the approved name']);
  assert.equal(full.result.attempts[0].totals.passed, 5);
  assert.equal(full.result.attempts[0].totals.blocked, undefined);
  assert.ok(!JSON.stringify(full.result).includes(NAME), 'the summary is redacted at source');
  sanitizeDirectory({ dir: full.executionDir, secretValues: configuredSecrets(full.env) });
  for (const file of fs.readdirSync(full.executionDir, { recursive: true })) {
    const abs = path.join(full.executionDir, file);
    if (fs.statSync(abs).isFile() && /\.(json|txt|log|md|html)$/.test(abs)) assert.ok(!fs.readFileSync(abs, 'utf8').includes(NAME), `${file} contains no synthetic value after sanitising`);
  }
  assert.equal(fs.readFileSync(path.join(proj.dir, 'support', 'syntheticData.js'), 'utf8'), fs.readFileSync(path.join(REPO_ROOT, 'support', 'syntheticData.js'), 'utf8'));
});
