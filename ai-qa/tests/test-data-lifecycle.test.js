'use strict';

/**
 * Module-based functional testing with a generated-data lifecycle (revised strategy).
 *
 *  - Authentication is the existing Admin login; nothing per module.
 *  - No module needs pre-provisioned data or extra GitHub secrets: scenarios that change data generate unique synthetic
 *    AUTOQA- records, use only those, and are cleaned up and verified. Approved fixtures (support/syntheticData.js) stay
 *    available but optional.
 *  - Data operations are limited to what the GitHub issue authorised (read-only by default), in manual artifacts, in generated
 *    automation and at run time.
 *  - A record that cannot safely be created, or an operation that is not authorised, BLOCKS the scenario. An existing record
 *    is never modified or deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const testRecordsModule = require('../../support/testRecords');
const { createTestRecords, TestRecordError, MARKER } = testRecordsModule;
const { createSyntheticData } = require('../../support/syntheticData');
const { deriveAuthorizedOperations, parseOperationList, validateManualOperations } = require('../lib/authorized-operations');
const { buildIssueContext, loadConfig } = require('../lib/issue');
const { stateChangingMethods, scanAddedLines } = require('../lib/patch-gate');
const { validateAutomationStage } = require('../lib/stage-validate');
const { validateManualStage } = require('../lib/cross-validate');
const { summarizeCucumberReport, classifyFailure } = require('../lib/classify');
const { executeWithCorrections, buildTestEnv } = require('../lib/scoped-run');
const { findSensitive } = require('../lib/sanitize');
const { renderComment } = require('../lib/comment');
const { loadRunContext } = require('../lib/run-context');
const { buildSample, META } = require('./fixtures/sample-manual');
const { makeTempProject } = require('./fixtures/temp-project');
const { REPO_ROOT } = require('../lib/util');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-tdl-'));
const readJ = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const writeJ = (dir, name, value) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2)); };
const codeOf = (fn) => { try { fn(); } catch (error) { return error; } return assert.fail('expected an error'); };
const fixedClock = () => 1_800_000_000_000;

// ------------------------------------------------------------------ issue authorisation (deterministic, read-only default)
test('authorisation: read-only by default; only an explicit directive grants create/update/delete; prose never does', () => {
  const d = (scope) => deriveAuthorizedOperations(scope).operations;
  assert.deepEqual(d(''), ['read']);
  assert.deepEqual(d('Customers list, read-only.'), ['read']);
  // Ordinary words in a scope must never read as permission (the "add a filter" / "registration date" trap).
  assert.deepEqual(d('Validate the registration date column, add a filter, then remove the filter and edit nothing.'), ['read']);
  assert.deepEqual(d('Authorized operations: read, create'), ['read', 'create']);
  assert.deepEqual(d('Authorised operations: read; create; update'), ['read', 'create', 'update']);
  assert.deepEqual(d('Allowed actions - edit'), ['read', 'update']);
  assert.deepEqual(d('Authorized operations: CRUD'), ['read', 'create', 'update', 'delete']);
  assert.deepEqual(d('Permitted operations = create, delete'), ['read', 'create', 'delete']);
  // Deletion needs the word delete (or CRUD): create/update never imply it.
  assert.ok(!d('Authorized operations: create, update').includes('delete'));
  // Unknown words grant nothing; conflicting instructions fail closed.
  assert.deepEqual(d('Authorized operations: everything'), ['read']);
  const conflict = deriveAuthorizedOperations('Authorized operations: CRUD\nThis task is read-only.');
  assert.deepEqual([conflict.operations, conflict.source], [['read'], 'read-only']);
  assert.match(conflict.note, /fail closed/);
});

test('authorisation: the issue parser records it in the context, and the run context fails closed without it', () => {
  const { config, limits } = loadConfig(REPO_ROOT);
  const form = (scope) => ['Customers', 'Customers list for the admin role.', '- The Customers page lists customers.', '_No response_', '1. Sign in.\n2. Open Customers.', '_No response_', 'QA', scope, '- Manual test cases']
    .map((v, i) => `### ${['Target module', 'Feature description', 'Acceptance criteria', 'Requirement document references', 'Application flows', 'Application flow references', 'Environment', 'Testing scope', 'Expected deliverables'][i]}\n\n${v}\n`).join('\n');
  const ctx = (scope) => buildIssueContext({ body: form(scope), title: 'T', number: 5, author: 'octo', repository: 'acme/onezae', runId: '55', commitSha: 'abcdef1', config, limits, env: {}, repoRoot: REPO_ROOT });
  assert.deepEqual(ctx('Customers list, read-only.').authorizedOperations, ['read']);
  assert.deepEqual(ctx('Customers module.').authorizedOperations, ['read']);
  assert.deepEqual(ctx('Customers module.\nAuthorized operations: read, create, update, delete').authorizedOperations, ['read', 'create', 'update', 'delete']);

  const root = tmp();
  const context = ctx('Customers module.\nAuthorized operations: CRUD');
  writeJ(path.join(root, 'ai-qa-out', 'issue'), 'issue-context.json', context);
  fs.mkdirSync(path.join(root, 'ai-qa', 'config'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'), path.join(root, 'ai-qa', 'config', 'modules.json'));
  assert.deepEqual(loadRunContext(root).authorizedOperations, ['read', 'create', 'update', 'delete']);
  const legacy = { ...context }; delete legacy.authorizedOperations;
  writeJ(path.join(root, 'ai-qa-out', 'issue'), 'issue-context.json', legacy);
  assert.deepEqual(loadRunContext(root).authorizedOperations, ['read'], 'a context without the field authorises reading only');
  writeJ(path.join(root, 'ai-qa-out', 'issue'), 'issue-context.json', { ...context, authorizedOperations: ['delete'] });
  assert.deepEqual(loadRunContext(root).authorizedOperations, ['read'], 'a malformed set that lacks read fails closed too');
});

// ------------------------------------------------------------------ generated synthetic data
test('generated data: unique, marked, never personal; e-mails only on the reserved test domain; passes the sensitive-data scan', () => {
  const records = createTestRecords({ env: {} });
  const names = new Set(Array.from({ length: 500 }, () => records.uniqueName('customers')));
  assert.equal(names.size, 500, 'unique even when generated in the same millisecond');
  for (const name of names) {
    assert.match(name, /^AUTOQA-customer-[a-z0-9]{1,8}-[a-z0-9]{3,}$/);
    assert.deepEqual(findSensitive(name), []);
    assert.ok(name.length <= 40, 'short enough for ordinary form fields');
  }
  const email = records.uniqueEmail('Customers');
  assert.match(email, /^autoqa\.customer\.[a-z0-9]+\.[a-z0-9]{3,}@example\.test$/);
  assert.deepEqual(findSensitive(email), []);
  assert.match(createTestRecords({ env: {}, now: fixedClock, random: () => 'abcd' }).uniqueName('Active Rides!', 'Edit Name'), /^AUTOQA-activeri-editname-[a-z0-9]{1,8}-0abcd$/);
  assert.equal(MARKER, 'AUTOQA');
});

// ------------------------------------------------------------------ run-time authorisation
test('run-time authorisation: unset means read only; each write operation needs its own grant; refusal BLOCKS', () => {
  const at = (value) => createTestRecords({ env: value === undefined ? {} : { AI_QA_DATA_OPERATIONS: value } });
  assert.deepEqual(at(undefined).authorizedOperations(), ['read']);
  assert.deepEqual(at('').authorizedOperations(), ['read']);
  assert.deepEqual(at('garbage, drop-database').authorizedOperations(), ['read']);
  assert.deepEqual(at('create,update').authorizedOperations(), ['read', 'create', 'update']);
  for (const value of [undefined, 'read', 'update']) {
    const error = codeOf(() => at(value).beforeCreate());
    assert.equal(error.code, 'TEST_OPERATION_NOT_AUTHORIZED');
    assert.match(error.message, /create is not authorised for this run .* Scenario BLOCKED/);
  }
  assert.doesNotThrow(() => at('create').beforeCreate());
  const records = at('create,update');
  records.begin();
  const name = records.uniqueName('customers');
  records.register('customers', { name, cleanup: async () => {} });
  assert.doesNotThrow(() => records.beforeUpdate('customers', name));
  assert.equal(codeOf(() => records.beforeDelete('customers', name)).code, 'TEST_OPERATION_NOT_AUTHORIZED', 'update never implies delete');
  assert.equal(codeOf(() => records.requireAuthorized('truncate')).code, 'TEST_OPERATION_NOT_AUTHORIZED');
  // The pipeline-side parser and the trusted module must read a list identically.
  for (const value of ['', 'read', 'create,update', 'CRUD', 'delete, nonsense', undefined]) assert.deepEqual(parseOperationList(value), at(value).authorizedOperations(), String(value));
});

// ------------------------------------------------------------------ ownership: never an arbitrary existing record
test('ownership: only records this scenario created (or an approved fixture) can be changed; a name containing "QA" proves nothing', () => {
  const records = createTestRecords({ env: { AI_QA_DATA_OPERATIONS: 'create,update,delete', QA_SYNTHETIC_CUSTOMER_NAME: 'Approved Fixture Customer' } });
  records.begin();
  const mine = records.uniqueName('customers');
  records.register('customers', { name: mine, id: 'ID-77', cleanup: async () => {} });
  assert.equal(records.owns('customers', mine), true);
  assert.equal(records.owns('Customers', ' ID-77 '), true, 'by identifier, case-insensitive module, trimmed');
  assert.doesNotThrow(() => records.beforeDelete('customers', mine));

  for (const real of ['Jane Doe', 'QA Real Customer', 'qa.customer@company.in', 'AUTOQA-cust-lookalike-0000', 'AUTOQA-cust-m4k2x9ab-3fa1', '', undefined]) {
    const error = codeOf(() => records.beforeUpdate('customers', real));
    assert.equal(error.code, 'TEST_RECORD_NOT_OWNED', String(real));
    assert.ok(!error.message.includes('Jane') && !error.message.includes('company.in') && !error.message.includes('QA Real'), 'the value is withheld: it may be personal data');
    assert.equal(codeOf(() => records.beforeDelete('customers', real)).code, 'TEST_RECORD_NOT_OWNED');
  }
  assert.equal(codeOf(() => records.beforeDelete('fleets', mine)).code, 'TEST_RECORD_NOT_OWNED', 'ownership is per module');
  // Registration itself is restricted to generated, marked names and requires a cleanup.
  assert.equal(codeOf(() => records.register('customers', { name: 'Jane Doe', cleanup: async () => {} })).code, 'TEST_RECORD_NOT_OWNED');
  assert.equal(codeOf(() => records.register('customers', { name: mine })).code, 'TEST_RECORD_NOT_OWNED');
  // A rename must keep the marker, and ownership follows the new name.
  const renamed = records.uniqueName('customers', 'edit');
  records.renamed('customers', mine, renamed);
  assert.equal(records.owns('customers', mine), false);
  assert.equal(records.owns('customers', renamed), true);
  assert.equal(codeOf(() => records.renamed('customers', renamed, 'Plain Name')).code, 'TEST_RECORD_NOT_OWNED');
  // begin() starts every scenario clean: ownership never leaks across scenarios.
  records.begin();
  assert.equal(records.owns('customers', renamed), false);
  assert.equal(codeOf(() => records.beforeDelete('customers', renamed)).code, 'TEST_RECORD_NOT_OWNED');
});

test('optional fixtures stay usable: an approved fixture can be adopted (never auto-cleaned); an unprovisioned one BLOCKS', () => {
  const provisioned = createTestRecords({ env: { AI_QA_DATA_OPERATIONS: 'update', QA_SYNTHETIC_CUSTOMER_NAME: 'Approved Fixture Customer' }, fixtures: createSyntheticData({ env: { QA_SYNTHETIC_CUSTOMER_NAME: 'Approved Fixture Customer' } }) });
  provisioned.begin();
  assert.equal(provisioned.adoptFixture('customers', 'name'), 'Approved Fixture Customer');
  assert.doesNotThrow(() => provisioned.beforeUpdate('customers', 'Approved Fixture Customer'));
  assert.deepEqual(provisioned.pending(), [], 'a fixture is not scheduled for cleanup');
  const missing = createTestRecords({ env: {}, fixtures: createSyntheticData({ env: {} }) });
  missing.begin();
  assert.equal(codeOf(() => missing.adoptFixture('customers', 'name')).code, 'SYNTHETIC_FIXTURE_UNAVAILABLE');
  assert.equal(codeOf(() => missing.adoptFixture('customers', 'email')).code, 'SYNTHETIC_FIXTURE_UNAVAILABLE');
});

test('unsupported creation BLOCKS the scenario and names no workaround', () => {
  const error = codeOf(() => createTestRecords({ env: {} }).blocked('the Create Customer form is not available to this role'));
  assert.equal(error.code, 'TEST_RECORD_BLOCKED');
  assert.match(error.message, /Scenario BLOCKED; no existing record is used instead/);
});

// ------------------------------------------------------------------ cleanup lifecycle
test('cleanup: remaining records are removed newest-first and verified; failures are reported with the leftovers named', async () => {
  const records = createTestRecords({ env: { AI_QA_DATA_OPERATIONS: 'create,delete' } });
  records.begin();
  const order = [];
  const add = (label, { cleanup, verify } = {}) => {
    const name = records.uniqueName('customers', label);
    records.register('customers', { name, cleanup: cleanup || (async () => { order.push(label); }), verifyRemoved: verify });
    return name;
  };
  add('first');
  add('second', { verify: async () => true });
  const gone = add('deleted');
  records.beforeDelete('customers', gone);
  records.markRemoved('customers', gone);
  assert.equal(records.pending().length, 2);
  const report = await records.cleanupAll();
  assert.deepEqual(order, ['second', 'first'], 'newest first; a record already deleted and verified is not touched again');
  assert.equal(report.cleaned.length, 2);
  assert.equal(records.cleanupError(report), null);
  assert.deepEqual(records.pending(), []);

  // A cleanup that throws, one that "succeeds" but whose verification finds the record, and a good one.
  records.begin();
  const bad = add('throws', { cleanup: async () => { throw new Error('Delete button not found'); } });
  const stuck = add('stuck', { cleanup: async () => {}, verify: async () => false });
  add('fine');
  const failedReport = await records.cleanupAll();
  assert.deepEqual(failedReport.cleaned.map((r) => r.name.split('-')[2]), ['fine']);
  assert.deepEqual(failedReport.failed.map((f) => f.name).sort(), [bad, stuck].sort());
  const error = records.cleanupError(failedReport);
  assert.equal(error.code, 'TEST_DATA_CLEANUP_FAILED');
  assert.match(error.message, /2 synthetic record\(s\) could not be cleaned up and need manual removal/);
  assert.ok(error.message.includes(bad) && error.message.includes(stuck), 'the leftovers are named so a human can remove them');
  assert.match(error.message, /Delete button not found/);
  assert.match(error.message, /still present after cleanup/);
  assert.equal(error.leftovers.length, 2);
  // cleanupAll never throws, whatever the callbacks do.
  records.begin();
  add('rejects', { cleanup: () => Promise.reject(new Error('boom')) });
  await assert.doesNotReject(() => records.cleanupAll());
});

// ------------------------------------------------------------------ static gate: guards and authorisation of generated code
const pagePatch = (...body) => `diff --git a/pages/CustomersPage.js b/pages/CustomersPage.js\nnew file mode 100644\n--- /dev/null\n+++ b/pages/CustomersPage.js\n@@ -0,0 +1,${body.length} @@\n${body.map((l) => `+${l}`).join('\n')}\n`;

test('patch gate: state-changing page methods must call the owned-record guard; read-only and UI helpers are unaffected', () => {
  const unguarded = pagePatch('class CustomersPage {', '  async createCustomer(data) {', '  }', '  async renameCustomer(name, next) {', '  }', '  async deleteCustomer(name) {', '  }', '}');
  const problems = scanAddedLines(unguarded);
  for (const [method, guard] of [['create', 'beforeCreate'], ['update', 'beforeUpdate'], ['delete', 'beforeDelete']]) {
    assert.ok(problems.some((p) => p.includes(`added ${method} method`) && p.includes(guard)), `${method}: ${problems.join(' | ')}`);
  }
  const guarded = pagePatch(
    "const testRecords = require('../support/testRecords');", 'class CustomersPage {',
    '  async createCustomer(data) {', '    testRecords.beforeCreate();', '  }',
    '  async renameCustomer(name, next) {', "    testRecords.beforeUpdate('customers', name);", '  }',
    '  async deleteCustomer(name) {', "    testRecords.beforeDelete('customers', name);", '  }', '}');
  assert.deepEqual(scanAddedLines(guarded), []);
  assert.deepEqual(stateChangingMethods(guarded).map((m) => `${m.operation}:${m.name}`), ['create:createCustomer', 'update:renameCustomer', 'delete:deleteCustomer']);
  const readOnly = pagePatch('class CustomersPage {', '  async openCreateForm() {', '  }', '  async openEditForm() {', '  }', '  async verifyDeleteButtonVisible() {', '  }', '  async deletedRowCount() {', '  }', '  async searchFor(term) {', '  }', '  async selectFilter(name) {', '  }', '}');
  assert.deepEqual(stateChangingMethods(readOnly), []);
  assert.deepEqual(scanAddedLines(readOnly), []);
  // Only pages/ and utils/ code defines page behaviour; features and step bindings are not scanned for method names.
  assert.deepEqual(stateChangingMethods('diff --git a/features/C.feature b/features/C.feature\n+++ b/features/C.feature\n+  async deleteCustomer(name) {\n'), []);
});

test('automation stage: a read-only issue is never expanded into state-changing automation; granted operations pass', () => {
  const manualDir = buildSample(tmp());
  const cases = readJ(manualDir, 'manual-test-cases.json').testCases;
  const coverage = cases.map((c) => ({ testCaseId: c.id, requirementIds: c.requirementIds, status: 'NEW', featureFile: 'features/AdminLogin.feature', scenarioName: 'x', tags: ['@LOGIN-001'], rationale: 'r' }));
  const filesChanged = [{ path: 'pages/CustomersPage.js', action: 'created', reason: 'r' }];
  const result = { meta: META, decision: 'NEW_AUTOMATION', coverage, filesChanged, executionTags: ['@LOGIN-001'], executionPaths: ['features/AdminLogin.feature'], duplicateFindings: [], preExistingViolations: [] };
  const handoff = { meta: META, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', status: 'READY', summary: 's', outputs: ['automation-result.json'], openQuestions: [], blockers: [] };
  const patch = pagePatch("const testRecords = require('../support/testRecords');", 'class CustomersPage {', '  async createCustomer(d) {', '    testRecords.beforeCreate();', '  }', '  async deleteCustomer(n) {', "    testRecords.beforeDelete('customers', n);", '  }', '}');
  const errorsFor = (authorizedOperations) => {
    const dir = tmp();
    writeJ(dir, 'automation-result.json', result); writeJ(dir, 'traceability-matrix.json', { meta: META, stage: 'automation', rows: [] }); writeJ(dir, 'agent-handoff.json', handoff);
    fs.writeFileSync(path.join(dir, 'automation.patch'), patch);
    return validateAutomationStage({ dir, manualDir, runContext: { meta: META, writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'], authorizedOperations } }).errors.filter((e) => /authoris/.test(e));
  };
  const readOnly = errorsFor(['read']);
  assert.ok(readOnly.some((e) => /adds create operation\(s\) createCustomer\(\), but the issue authorises only: read/.test(e)), readOnly.join(' | '));
  assert.ok(readOnly.some((e) => /adds delete operation\(s\) deleteCustomer\(\)/.test(e)));
  const partial = errorsFor(['read', 'create']);
  assert.equal(partial.length, 1);
  assert.match(partial[0], /delete operation\(s\) deleteCustomer\(\).*only: read, create/);
  assert.deepEqual(errorsFor(['read', 'create', 'update', 'delete']), []);
});

// ------------------------------------------------------------------ manual artifacts
test('manual artifacts: CRUD cases need authorisation and recorded cleanup; additional coverage is distinguishable; samples stay valid', () => {
  const run = (mutate, authorizedOperations) => {
    const dir = buildSample(tmp());
    if (mutate) mutate(dir);
    return validateManualStage({ dir, runContext: { meta: META, ...(authorizedOperations ? { authorizedOperations } : {}) }, maxScenarios: 5 });
  };
  const patchCase = (index, fields) => (dir) => { const v = readJ(dir, 'manual-test-cases.json'); Object.assign(v.testCases[index], fields); writeJ(dir, 'manual-test-cases.json', v); };
  const patchExecution = (index, fields) => (dir) => { const v = readJ(dir, 'manual-execution-results.json'); Object.assign(v.executions[index], fields); writeJ(dir, 'manual-execution-results.json', v); };
  const both = (...fns) => (dir) => fns.forEach((f) => f(dir));
  const has = (r, re) => r.errors.some((e) => re.test(e));

  assert.deepEqual(run().errors, [], 'the committed sample set is unaffected by the new optional fields');
  assert.deepEqual(run(patchCase(0, { coverage: 'documented', operation: 'read' }), ['read']).errors, []);
  assert.deepEqual(run(patchCase(1, { coverage: 'additional' }), ['read']).errors, []);

  const deleteCase = patchCase(0, { operation: 'delete', coverage: 'documented' });
  assert.ok(has(run(deleteCase, ['read']), /MTC-LOGIN-001: operation "delete" is not authorised .*read-only issues are never expanded/));
  assert.ok(has(run(patchCase(0, { operation: 'create' }), ['read']), /operation "create" is not authorised/));
  assert.ok(!has(run(deleteCase, ['read', 'create', 'update', 'delete']), /not authorised/));
  assert.ok(!has(run(deleteCase), /not authorised/), 'without a run context (the agent\'s own self-check) only the cleanup rule applies');

  // An executed case that changes data must say what happened to its synthetic records.
  const createCase = patchCase(0, { operation: 'create' });
  assert.ok(has(run(createCase, ['read', 'create']), /MTC-LOGIN-001: a case that creates data must record cleanup/));
  for (const status of ['DONE', 'NOT_REQUIRED', 'NOT_SUPPORTED']) assert.ok(!has(run(both(createCase, patchExecution(0, { cleanup: { status } })), ['read', 'create']), /must record cleanup/), status);
  const failed = run(both(createCase, patchExecution(0, { cleanup: { status: 'FAILED', note: 'Delete action was disabled' } })), ['read', 'create']);
  assert.ok(!has(failed, /must record cleanup/));
  assert.ok(failed.warnings.some((w) => /MTC-LOGIN-001: cleanup FAILED/.test(w)), 'a cleanup failure is reported, not hidden');
  // Schema: unknown operation/coverage/cleanup values are rejected.
  assert.ok(has(run(patchCase(0, { operation: 'truncate' })), /operation/));
  assert.ok(has(run(patchCase(0, { coverage: 'maybe' })), /coverage/));
  assert.ok(has(run(patchExecution(0, { cleanup: { status: 'MAYBE' } })), /cleanup/));
  // Direct unit use.
  assert.deepEqual(validateManualOperations({ cases: { testCases: [{ id: 'MTC-X-001', operation: 'read' }] }, results: { executions: [] }, authorized: ['read'] }), { errors: [], warnings: [] });
});

test('issue comment: states the authorised operations, lists data-changing cases and flags failed cleanup', () => {
  const root = tmp();
  const manual = path.join(root, 'manual');
  fs.cpSync(buildSample(tmp()), manual, { recursive: true });
  const cases = readJ(manual, 'manual-test-cases.json');
  cases.testCases[0].operation = 'create'; cases.testCases[1].operation = 'delete';
  writeJ(manual, 'manual-test-cases.json', cases);
  const results = readJ(manual, 'manual-execution-results.json');
  results.executions[0].cleanup = { status: 'DONE' };
  results.executions[1].cleanup = { status: 'FAILED', note: 'the Delete action stayed disabled' };
  writeJ(manual, 'manual-execution-results.json', results);
  writeJ(manual, 'artifact-manifest.json', { validation: { passed: true, errors: [], warnings: [] } });
  writeJ(path.join(root, 'issue'), 'issue-context.json', { authorizedOperations: ['read', 'create', 'update', 'delete'], validation: { valid: true, errors: [] } });
  const body = renderComment({ issueNumber: 5, runId: '1', repository: 'acme/onezae', needs: {}, outRoot: root });
  assert.match(body, /Authorised data operations \(from the issue's testing scope\): \*\*read, create, update, delete\*\*/);
  assert.match(body, /\| MTC-LOGIN-001 \| create \| DONE \|/);
  assert.match(body, /\| MTC-LOGIN-002 \| delete \| FAILED — the Delete action stayed disabled \|/);
  assert.match(body, /Cleanup failed\*\* for MTC-LOGIN-002/);
  // Read-only default is stated plainly.
  writeJ(path.join(root, 'issue'), 'issue-context.json', { validation: { valid: true, errors: [] } });
  const plain = renderComment({ issueNumber: 5, runId: '1', repository: 'acme/onezae', needs: {}, outRoot: root });
  assert.match(plain, /Authorised data operations .*: \*\*read\*\*/);
});

// ------------------------------------------------------------------ classification and status
test('classification: blocked records/operations are BLOCKED, touching an existing record is an automation defect, failed cleanup is reported', async () => {
  assert.equal(classifyFailure({ message: 'TEST_RECORD_BLOCKED: the create form is not available. Scenario BLOCKED' }).classification, 'FIXTURE_UNAVAILABLE');
  assert.equal(classifyFailure({ message: 'TEST_OPERATION_NOT_AUTHORIZED: delete is not authorised for this run' }).classification, 'FIXTURE_UNAVAILABLE');
  const owned = classifyFailure({ message: 'TEST_RECORD_NOT_OWNED: the customers record is not one created by this scenario' });
  assert.deepEqual([owned.classification, owned.confidence], ['AUTOMATION_CODE_DEFECT', 'high']);
  const cleanup = classifyFailure({ message: 'TEST_DATA_CLEANUP_FAILED: 1 synthetic record(s) could not be cleaned up: TimeoutError waiting for Delete (502 Bad Gateway)' });
  assert.deepEqual([cleanup.classification, cleanup.confidence], ['TEST_DATA_ISSUE', 'high'], 'the rule wins over words inside the reason text');

  const hook = (error) => ({ type: 'scenario', name: 's', tags: [{ name: '@CUST-1' }], steps: [{ keyword: 'After', hidden: true, result: { status: 'failed', error_message: error } }, { keyword: 'Given ', name: 'x', result: { status: 'passed' } }] });
  const summary = summarizeCucumberReport([{ elements: [hook('TEST_DATA_CLEANUP_FAILED: 1 synthetic record(s) could not be cleaned up')] }]);
  assert.equal(summary.totals.failed, 1, 'an After-hook cleanup failure fails the scenario even though every step passed');
  assert.equal(summary.failures[0].classification, 'TEST_DATA_ISSUE');
  const run = (elements) => executeWithCorrections({ paths: ['features/Customers.feature'], tags: ['@CUST-1'], allowedPaths: ['features/Customers.feature'], tagIndex: {}, maxCorrections: 0, corrector: null, executionDir: tmp(), runner: () => ({ exitCode: 1, log: '', report: [{ elements }] }), saver: () => {} });
  assert.equal((await run([hook('TEST_DATA_CLEANUP_FAILED: x')])).finalStatus, 'FAILED', 'cleanup failures are reported, the run is not green');
  const blocked = { type: 'scenario', name: 'b', tags: [{ name: '@CUST-1' }], steps: [{ keyword: 'When ', name: 'creates', result: { status: 'failed', error_message: 'Error: TEST_RECORD_BLOCKED: no create form' } }] };
  assert.equal((await run([blocked])).finalStatus, 'BLOCKED');
});

test('wiring: the pipeline sets the data operations from the issue context; callers cannot widen them; no new GitHub secrets are required', () => {
  const script = fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'scripts', 'run-scoped-tests.js'), 'utf8');
  assert.match(script, /\.\.\.process\.env, AI_QA_DATA_OPERATIONS: runContext\.authorizedOperations\.join\(','\)/);
  const env = buildTestEnv({ AI_QA_DATA_OPERATIONS: 'read,create', AI_QA_AUTH_METHOD: 'api_key', ANTHROPIC_API_KEY: 'k', PATH: '/bin' });
  assert.equal(env.AI_QA_DATA_OPERATIONS, 'read,create', 'reaches Cucumber (it is not a credential)');
  assert.equal(env.AI_QA_AUTH_METHOD, undefined);
  const wf = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
  const secrets = new Set([...JSON.stringify(wf).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...secrets].filter((s) => /^QA_SYNTHETIC_/.test(s)).sort(), ['QA_SYNTHETIC_CUSTOMER_ID', 'QA_SYNTHETIC_CUSTOMER_NAME'], 'only the two optional fixture secrets exist; no secret is added per module');
  assert.ok(!secrets.has('QA_CUSTOMER_EMAIL') && !secrets.has('QA_CUSTOMER_PASSWORD'), 'no separate authentication for modules');
  const template = fs.readFileSync(path.join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', 'ai-qa-task.yml'), 'utf8');
  assert.match(template, /READ-ONLY unless you authorise more with a line such as `Authorized operations:/);
  const gateSource = fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'lib', 'patch-gate.js'), 'utf8');
  assert.match(gateSource, /reads the environment wholesale/, 'the environment-access rule is still in place');
});

// ------------------------------------------------------------------ real Cucumber run through the real hooks: no fixture secrets needed
const STEPS = `
const assert = require('node:assert/strict');
const { Given, When, Then } = require('@cucumber/cucumber');
const testRecords = require('../support/testRecords');
const REAL = 'Existing Real Person';
const app = { rows: [REAL] };
const has = (name) => app.rows.includes(name);
const track = (world, name) => testRecords.register('customers', { name, cleanup: async (current) => { app.rows = app.rows.filter((n) => n !== current); }, verifyRemoved: async (current) => !has(current) });
Given('the customers module is open', async function () {});
When('a synthetic customer is created', async function () { testRecords.beforeCreate(); this.syn = testRecords.uniqueName('customers'); app.rows.push(this.syn); track(this, this.syn); });
When('the synthetic customer is renamed', async function () { testRecords.beforeUpdate('customers', this.syn); const next = testRecords.uniqueName('customers', 'edit'); app.rows = app.rows.map((n) => (n === this.syn ? next : n)); testRecords.renamed('customers', this.syn, next); this.syn = next; });
When('the synthetic customer is deleted', async function () { testRecords.beforeDelete('customers', this.syn); app.rows = app.rows.filter((n) => n !== this.syn); testRecords.markRemoved('customers', this.syn); });
When('an existing customer is deleted', async function () { testRecords.beforeDelete('customers', REAL); app.rows = []; });
When('a synthetic customer is created but its cleanup is broken', async function () { testRecords.beforeCreate(); const name = testRecords.uniqueName('customers', 'broken'); app.rows.push(name); testRecords.register('customers', { name, cleanup: async () => { throw new Error('Delete button not found'); } }); });
When('a customer cannot be created', async function () { testRecords.blocked('the Create Customer form is not available to this role'); });
Then('the synthetic customer is gone', async function () { assert.equal(has(this.syn), false); });
Then('no synthetic customers remain', async function () { assert.deepEqual(app.rows.filter((n) => n.startsWith('AUTOQA-')), []); });
Then('the existing customer is still present', async function () { assert.equal(has(REAL), true); });
`;
const FEATURE = `@Customers
Feature: Customers module testing with a generated-data lifecycle

  @CUST-101
  Scenario: Create, rename and delete a synthetic customer
    Given the customers module is open
    When a synthetic customer is created
    And the synthetic customer is renamed
    And the synthetic customer is deleted
    Then the synthetic customer is gone

  @CUST-102
  Scenario: A customer left behind is cleaned up after the scenario
    When a synthetic customer is created

  @CUST-103
  Scenario: The previous scenario's cleanup was real
    Then no synthetic customers remain

  @CUST-104
  Scenario: Deleting an existing customer is refused
    When an existing customer is deleted

  @CUST-105
  Scenario: The existing customer was not touched
    Then the existing customer is still present

  @CUST-106
  Scenario: Broken cleanup is reported
    When a synthetic customer is created but its cleanup is broken

  @CUST-107
  Scenario: A record that cannot be created BLOCKS the scenario
    When a customer cannot be created

  @CUST-108
  Scenario: Navigation needs no data at all
    Given the customers module is open
`;
const TAGS = ['@CUST-101', '@CUST-102', '@CUST-103', '@CUST-104', '@CUST-105', '@CUST-106', '@CUST-107', '@CUST-108'];

test('real run through support/hooks.js: generated records are created, changed, deleted and cleaned up with NO fixture secrets; unsafe actions are refused', { timeout: 400000 }, async () => {
  const proj = makeTempProject();
  fs.writeFileSync(path.join(proj.dir, 'features', 'Customers.feature'), FEATURE);
  fs.writeFileSync(path.join(proj.dir, 'step_definitions', 'Customers.steps.js'), STEPS);
  const run = async (operations, tags) => {
    const base = { ...process.env, HEADLESS: 'true', CI: 'true', QA_SYNTHETIC_CUSTOMER_NAME: undefined, QA_SYNTHETIC_CUSTOMER_ID: undefined, AI_QA_DATA_OPERATIONS: operations };
    const env = buildTestEnv(base);
    assert.equal(env.QA_SYNTHETIC_CUSTOMER_NAME, undefined, 'precondition: no fixture variable is configured anywhere');
    const result = await executeWithCorrections({ paths: ['features/Customers.feature'], tags, allowedPaths: ['features/Customers.feature'], tagIndex: {}, maxCorrections: 0, corrector: null, executionDir: tmp(), env, repoRoot: proj.dir });
    const failures = Object.fromEntries(result.attempts[0].failures.map((f) => [f.tags.find((t) => /^@CUST-1\d\d$/.test(t)), f]));
    return { result, failures, totals: result.attempts[0].totals };
  };

  // Everything authorised: ordinary CRUD works with no pre-provisioned data and no fixture secret.
  const crud = await run('read,create,update,delete', TAGS);
  assert.equal(crud.result.finalStatus, 'FAILED', 'real failures are reported as FAILED, not hidden by the passes');
  assert.deepEqual(crud.totals, { scenarios: 8, passed: 5, failed: 2, undefined: 0, skipped: 0, blocked: 1 }, JSON.stringify(crud.failures));
  assert.equal(crud.failures['@CUST-101'], undefined, 'create -> rename -> delete -> verified gone passes');
  assert.equal(crud.failures['@CUST-102'], undefined, 'a record left behind is cleaned up by the After hook and the scenario still passes');
  assert.equal(crud.failures['@CUST-103'], undefined, 'and that cleanup is real: no AUTOQA- record remains');
  assert.equal(crud.failures['@CUST-108'], undefined, 'navigation needs no data');
  // An existing (real) customer is never modified or deleted.
  assert.equal(crud.failures['@CUST-104'].classification, 'AUTOMATION_CODE_DEFECT');
  assert.match(crud.failures['@CUST-104'].message, /TEST_RECORD_NOT_OWNED/);
  assert.ok(!crud.failures['@CUST-104'].message.includes('Existing Real Person'), 'the real record is never named');
  assert.equal(crud.failures['@CUST-105'], undefined, 'the existing customer is untouched');
  // Cleanup that cannot complete is reported, naming the leftover synthetic record.
  assert.equal(crud.failures['@CUST-106'].classification, 'TEST_DATA_ISSUE');
  assert.match(crud.failures['@CUST-106'].message, /TEST_DATA_CLEANUP_FAILED: 1 synthetic record\(s\) could not be cleaned up and need manual removal: customers AUTOQA-customer-broken-/);
  // A record that cannot safely be created BLOCKS.
  assert.equal(crud.failures['@CUST-107'].classification, 'FIXTURE_UNAVAILABLE');

  // Read-only (the default): creating is not authorised, so the scenarios are BLOCKED and nothing is created. Navigation passes.
  const readOnly = await run('read', ['@CUST-101', '@CUST-102', '@CUST-108']);
  assert.equal(readOnly.result.finalStatus, 'BLOCKED');
  assert.deepEqual(readOnly.totals, { scenarios: 3, passed: 1, failed: 0, undefined: 0, skipped: 0, blocked: 2 });
  assert.match(readOnly.failures['@CUST-101'].message, /TEST_OPERATION_NOT_AUTHORIZED: create is not authorised for this run/);
  // Unset behaves exactly like read-only (fail closed).
  const unset = await run(undefined, ['@CUST-101']);
  assert.equal(unset.result.finalStatus, 'BLOCKED');

  // Create and update are authorised but delete is not: the delete step is BLOCKED and what was created is still cleaned up.
  const noDelete = await run('read,create,update', ['@CUST-101', '@CUST-103']);
  assert.equal(noDelete.result.finalStatus, 'BLOCKED');
  assert.match(noDelete.failures['@CUST-101'].message, /TEST_OPERATION_NOT_AUTHORIZED: delete is not authorised/);
  assert.equal(noDelete.failures['@CUST-103'], undefined, 'nothing was left behind after the blocked scenario');
});

test('cleanup receives the record\'s CURRENT name, so a rename can never leave a record behind', async () => {
  const records = createTestRecords({ env: { AI_QA_DATA_OPERATIONS: 'create,update' } });
  records.begin();
  const rows = new Set();
  const original = records.uniqueName('customers');
  rows.add(original);
  records.register('customers', { name: original, cleanup: async (current) => { rows.delete(current); }, verifyRemoved: async (current) => !rows.has(current) });
  const renamed = records.uniqueName('customers', 'edit');
  rows.delete(original); rows.add(renamed);
  records.renamed('customers', original, renamed);
  const report = await records.cleanupAll();
  assert.deepEqual(report.cleaned.map((r) => r.name), [renamed]);
  assert.equal(rows.size, 0, 'the renamed record was the one removed');
  assert.deepEqual(records.pending(), []);
});
