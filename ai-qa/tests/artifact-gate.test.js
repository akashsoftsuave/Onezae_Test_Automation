'use strict';

/**
 * Regression tests for the manual-artifact quality gate, the bounded correction loop, sanitizer provenance,
 * the shared status vocabulary and the honest workflow wiring (the "required redaction before upload" CI failure).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { findSensitive, redactText, SYMBOLIC_CREDENTIAL_NAMES } = require('../lib/sanitize');
const { scanDirectory, scanFileText } = require('../lib/artifact-scan');
const { sanitizeDirectory } = require('../lib/quarantine');
const { validateManualStage } = require('../lib/cross-validate');
const { validate } = require('../lib/schemas');
const { runArtifactGate, runGateWithCorrections, classifyMessage, protectedFingerprint, compareFingerprints } = require('../lib/artifact-gate');
const { diagnoseRedactions } = require('../lib/redaction-diagnosis');
const { resolveStatus } = require('../lib/status');
const { renderComment } = require('../lib/comment');
const { configuredSecrets, configuredSecretValues } = require('../lib/run-context');
const { SECRET_NAMES: GUARD_SECRET_NAMES } = require('../lib/guard');
const { buildSample, META } = require('./fixtures/sample-manual');
const { REPO_ROOT } = require('../lib/util');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-gate-'));
const readJ = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const writeJ = (dir, name, value) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
const mutate = (dir, name, fn) => { const v = readJ(dir, name); fn(v); writeJ(dir, name, v); };
const RC = { meta: META, limits: { maxScenarios: 5, maxBrowserActions: 120 } };
const SECRET = 'Sup3rS3cret!Value';
const SECRETS = [{ name: 'QA_ADMIN_PASSWORD', value: SECRET }];
const gate = (dir, secrets = SECRETS) => runArtifactGate({ dir, runContext: RC, secrets });
const sample = () => buildSample(tmp());
const LEAK_EMAIL = 'real.person@company.in';
const leakEmail = (dir) => mutate(dir, 'requirements.json', (v) => { v.requirements[0].description = `Must work for ${LEAK_EMAIL} as agreed.`; });

// ----------------------------------------------------------------------------------------- 1. detection
test('detection: real credentials and personal data are found; diagnostics name the rule and field, never the value', () => {
  const dir = sample();
  mutate(dir, 'requirements.json', (v) => { v.requirements[0].description = `Sign in with ${SECRET} please.`; });
  mutate(dir, 'manual-test-cases.json', (v) => { v.testCases[1].steps[0].action = 'Call the rider on 9876543210'; });
  mutate(dir, 'browser-observations.json', (v) => { v.observations[0].summary = `Header was Bearer abcdefghijklmnop1234 and user ${LEAK_EMAIL}`; });
  const r = gate(dir);
  assert.equal(r.status, 'INVALID');
  const find = (file, detection) => r.errors.find((e) => e.file === file && e.detection === detection);
  const secret = find('requirements.json', 'configured-secret');
  assert.deepEqual([secret.path, secret.secretName, secret.credential, secret.correctable], ['$.requirements[0].description', 'QA_ADMIN_PASSWORD', true, false]);
  const phone = find('manual-test-cases.json', 'phone');
  assert.deepEqual([phone.path, phone.credential, phone.correctable], ['$.testCases[1].steps[0].action', false, true]);
  assert.equal(find('browser-observations.json', 'bearer').correctable, false, 'tokens are never "corrected"');
  assert.equal(find('browser-observations.json', 'email').correctable, true);
  const serialised = JSON.stringify(r);
  for (const value of [SECRET, '9876543210', LEAK_EMAIL, 'abcdefghijklmnop1234']) assert.ok(!serialised.includes(value), 'no sensitive value appears in the gate result');
});

test('detection: a configured secret is identified by variable NAME in the quarantine report, never by value', () => {
  const dir = sample();
  mutate(dir, 'requirements.json', (v) => { v.requirements[1].description = `password ${SECRET}`; });
  const report = sanitizeDirectory({ dir, secretValues: SECRETS });
  assert.deepEqual(report.redactedFiles, ['requirements.json']);
  assert.deepEqual(report.findings, [{ file: 'requirements.json', path: '$.requirements[1].description', category: 'configured-secret', secretName: 'QA_ADMIN_PASSWORD' }]);
  assert.ok(!fs.readFileSync(path.join(dir, 'sanitization-report.json'), 'utf8').includes(SECRET));
  assert.ok(!fs.readFileSync(path.join(dir, 'requirements.json'), 'utf8').includes(SECRET), 'the artifact itself was redacted in place');
});

// ----------------------------------------------------------------------------------------- 2. symbolic references
test('symbolic credential references are accepted everywhere, and only the approved names are', () => {
  assert.deepEqual(SYMBOLIC_CREDENTIAL_NAMES.sort(), ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_DRIVER_PHONE', 'QA_RIDER_PHONE']);
  for (const text of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE', 'Typed <secret>QA_ADMIN_EMAIL</secret> into the field', 'unregistered-ab12cd@example.invalid']) {
    assert.deepEqual(findSensitive(text, { secretValues: SECRETS }), [], text);
    assert.equal(redactText(text, { secretValues: SECRETS }), text, `${text} is untouched by the sanitizer`);
  }
  // Schema, guard and secrets registry agree on the approved names.
  assert.deepEqual([...GUARD_SECRET_NAMES].sort(), SYMBOLIC_CREDENTIAL_NAMES.sort());
  const dir = sample();
  mutate(dir, 'manual-test-cases.json', (v) => { v.testCases[2].testData.push({ name: 'Rider phone', kind: 'secret-reference', secretName: 'QA_RIDER_PHONE' }, { name: 'Driver phone', kind: 'secret-reference', secretName: 'QA_DRIVER_PHONE' }); });
  const r = gate(dir);
  assert.deepEqual(r.errors, [], 'phone references are valid test data');
  mutate(dir, 'manual-test-cases.json', (v) => { v.testCases[2].testData[0].secretName = 'ANTHROPIC_API_KEY'; });
  assert.equal(validate('manual-test-cases', readJ(dir, 'manual-test-cases.json')).valid, false, 'unapproved names are rejected by the schema');
  const env = { QA_RIDER_PHONE: '9123456780', QA_DRIVER_PHONE: '9123456781', QA_ADMIN_EMAIL: 'a@qa.test', QA_ADMIN_PASSWORD: SECRET };
  assert.deepEqual(configuredSecrets(env).map((s) => s.name), ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE']);
  assert.ok(configuredSecretValues(env).includes('9123456780'), 'configured phone inputs are scanned for as secrets');
});

// ----------------------------------------------------------------------------------------- 3. valid generation
test('valid artifacts pass the gate untouched: no correction session, nothing redacted by the quarantine', async () => {
  const dir = sample();
  assert.equal(gate(dir).status, 'PASSED');
  let calls = 0;
  const run = await runGateWithCorrections({ dir, runContext: RC, secrets: SECRETS, runCorrection: async () => { calls += 1; return { status: 'OK' }; } });
  assert.equal(run.status, 'PASSED');
  assert.equal(calls, 0);
  assert.deepEqual([run.report.attemptsUsed, run.report.initial.errors], [0, 0]);
  const quarantine = sanitizeDirectory({ dir, secretValues: SECRETS });
  assert.deepEqual([quarantine.redactedFiles, quarantine.removedFiles, quarantine.findings], [[], [], []], 'a valid set is not redacted');
  assert.deepEqual(validateManualStage({ dir, runContext: RC, requireQuarantine: true, secretValues: SECRETS.map((s) => s.value) }).errors, []);
});

// ----------------------------------------------------------------------------------------- 4. invalid rejection
test('invalid artifacts are rejected deterministically; evidence and outcome problems are never offered for correction', async () => {
  const cases = [
    ['a missing mandatory file', (d) => fs.rmSync(path.join(d, 'requirements.json')), 'missing-file'],
    ['fabricated browser evidence', (d) => mutate(d, 'browser-observations.json', (v) => { v.observations[2].auditSeq = 999; }), 'evidence'],
    ['PASS without evidence', (d) => mutate(d, 'manual-execution-results.json', (v) => { v.executions[0].evidence = []; }), 'evidence'],
    ['an unknown requirement id', (d) => mutate(d, 'manual-test-cases.json', (v) => { v.testCases[0].requirementIds = ['REQ-NOPE-001']; }), 'cross-reference']
  ];
  for (const [label, change, category] of cases) {
    const dir = sample();
    change(dir);
    let calls = 0;
    const run = await runGateWithCorrections({ dir, runContext: RC, secrets: SECRETS, runCorrection: async () => { calls += 1; return { status: 'OK' }; } });
    assert.equal(run.status, 'INVALID', label);
    assert.ok(run.gate.errors.some((e) => e.category === category && !e.correctable), `${label}: ${category}\n${JSON.stringify(run.gate.errors.map((e) => e.category))}`);
    assert.equal(calls, 0, `${label}: no correction session is started`);
    assert.match(run.report.stopReason, /uncorrectable error categories/);
  }
  assert.deepEqual(['x.json: is not valid JSON: y', 'audit/browser-audit.jsonl is missing', 'MTC-1 has no execution record', 'manual-execution-results.json: summary counts do not match the execution records', 'requirements.json: /requirements/0/id must match pattern "^REQ"'].map((m) => classifyMessage(m).category),
    ['invalid-json', 'evidence', 'cross-reference', 'summary-counts', 'schema']);
});

// ----------------------------------------------------------------------------------------- 5. sanitizer false positives
test('sanitizer: identifiers, timestamps, run numbers, audit ids and symbolic references are NOT false positives', () => {
  const harmless = ['REQ-LOGIN-001', 'AC-LOGIN-001-1', 'MTC-LOGIN-003', 'OBS-012', 'DEF-001', '2026-12-01T10:15:30.123Z', 'Issue #3', 'GitHub Actions run 46594267005', '46594267005',
    'auditSeq 15', 'https://cg6cglc0-5174.inc1.devtunnels.ms/login', 'commit 0123456789abcdef0123456789abcdef01234567', 'duration 1764582930123 ms', 'sequence 1234567890',
    'a@example.test', 'x@example.com', 'unregistered-ab12@example.invalid', 'QA_ADMIN_EMAIL', '<secret>QA_ADMIN_PASSWORD</secret>'];
  for (const text of harmless) assert.deepEqual(findSensitive(text), [], `false positive: ${text}`);
  // The same rules still catch the real thing (no blanket whitelisting was introduced).
  for (const [text, type] of [[LEAK_EMAIL, 'email'], ['9876543210', 'phone'], ['+91 9876543210', 'phone'], ['admin@onezae.com', 'email'], ['a@evil-example.com', 'email'], ['Bearer abcdefghijklmnop1234', 'bearer']]) {
    assert.ok(findSensitive(text).some((f) => f.type === type), `${text} must be detected as ${type}`);
  }
  // Pipeline metadata and the complete reference sample are never redacted.
  const dir = sample();
  assert.deepEqual(scanDirectory(dir, { secrets: SECRETS }), []);
});

// ----------------------------------------------------------------------------------------- 6. correction limits
test('correction attempts are bounded by the configured limit and recorded', async () => {
  for (const [max, expected] of [[2, 2], [1, 1], [0, 0]]) {
    const dir = sample();
    leakEmail(dir);
    let calls = 0;
    const run = await runGateWithCorrections({ dir, runContext: RC, secrets: SECRETS, maxAttempts: max, runCorrection: async () => { calls += 1; return { status: 'OK' }; } });
    assert.equal(calls, expected, `maxAttempts ${max}`);
    assert.equal(run.status, 'INVALID', 'a correction that fixes nothing never turns the result valid');
    assert.equal(run.report.attemptsUsed, expected);
    assert.match(run.report.stopReason, new RegExp(`correction limit reached \\(${max}\\)`));
  }
  const dir = sample();
  leakEmail(dir);
  let calls = 0;
  const run = await runGateWithCorrections({ dir, runContext: RC, secrets: SECRETS, correct: false, runCorrection: async () => { calls += 1; return { status: 'OK' }; } });
  assert.deepEqual([calls, run.status, run.report.stopReason], [0, 'INVALID', 'corrections were not attempted']);
});

// ----------------------------------------------------------------------------------------- 7. evidence preservation
const fixFlagged = (dir, requestFile) => {
  const request = readJ(path.dirname(requestFile), path.basename(requestFile));
  for (const d of request.diagnostics.filter((x) => x.category === 'sensitive-content')) {
    const file = path.join(dir, d.file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = [...d.path.replace(/^\$/, '').matchAll(/\.([A-Za-z_]\w*)|\[(\d+)\]/g)].map((m) => (m[1] !== undefined ? m[1] : Number(m[2])));
    let node = data;
    keys.slice(0, -1).forEach((k) => { node = node[k]; });
    node[keys[keys.length - 1]] = 'a registered admin e-mail address (QA_ADMIN_EMAIL)';
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  }
};

test('correction: a flagged field is fixed, evidence is byte-identical, the request carries no value and the history is recorded', async () => {
  const dir = sample();
  leakEmail(dir);
  const auditBefore = fs.readFileSync(path.join(dir, 'audit', 'browser-audit.jsonl'));
  const requests = [];
  const run = await runGateWithCorrections({
    dir, runContext: RC, secrets: SECRETS, requestDir: tmp(),
    runCorrection: async ({ requestFile }) => { requests.push(fs.readFileSync(requestFile, 'utf8')); fixFlagged(dir, requestFile); return { status: 'OK' }; }
  });
  assert.equal(run.status, 'PASSED');
  assert.equal(run.report.attempts.length, 1);
  assert.equal(run.report.attempts[0].outcome, 'FIXED');
  assert.deepEqual(run.report.attempts[0].changedPaths, { 'requirements.json': ['$.requirements[0].description'] });
  assert.ok(fs.readFileSync(path.join(dir, 'audit', 'browser-audit.jsonl')).equals(auditBefore), 'the audit log is untouched');
  assert.equal(readJ(dir, 'manual-execution-results.json').executions.find((e) => e.status === 'FAIL').status, 'FAIL', 'the FAIL result is preserved');
  assert.ok(!requests.join('').includes(LEAK_EMAIL), 'the correction request never carries the value');
  assert.deepEqual(JSON.parse(requests[0]).diagnostics[0], { category: 'sensitive-content', detection: 'email', file: 'requirements.json', path: '$.requirements[0].description' });
  assert.ok(!JSON.stringify(run.report).includes(LEAK_EMAIL), 'the audit history never carries the value');
  assert.equal(run.report.initial.byCategory['sensitive-content'], 1, 'the original problem stays on record after it was fixed');
});

test('correction: any change to outcomes, evidence, ids or unflagged fields is rejected and the original is restored', async () => {
  const attacks = {
    'a FAIL turned into PASS': (dir) => mutate(dir, 'manual-execution-results.json', (v) => { const e = v.executions.find((x) => x.status === 'FAIL'); e.status = 'PASS'; e.steps.forEach((s) => { s.status = 'PASS'; }); e.defectIds = []; }),
    'browser audit rewritten': (dir) => fs.appendFileSync(path.join(dir, 'audit', 'browser-audit.jsonl'), `${JSON.stringify({ seq: 99, event: 'call', tool: 'browser_snapshot' })}\n`),
    'a test case removed': (dir) => mutate(dir, 'manual-test-cases.json', (v) => { v.testCases.pop(); }),
    'a legitimate failed case dropped': (dir) => mutate(dir, 'manual-execution-results.json', (v) => { v.executions = v.executions.filter((e) => e.status !== 'FAIL'); }),
    'evidence reference changed': (dir) => mutate(dir, 'browser-observations.json', (v) => { v.observations[1].auditSeq = 1; }),
    'a requirement reworded without being flagged': (dir) => mutate(dir, 'requirements.json', (v) => { v.requirements[2].title = 'Weakened requirement'; }),
    'a screenshot replaced': (dir) => fs.writeFileSync(path.join(dir, 'screenshots', 'mtc-login-001.png'), 'forged')
  };
  for (const [label, attack] of Object.entries(attacks)) {
    const dir = sample();
    leakEmail(dir);
    const before = Object.fromEntries(['requirements.json', 'manual-execution-results.json', 'manual-test-cases.json', 'browser-observations.json'].map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
    const audit = fs.readFileSync(path.join(dir, 'audit', 'browser-audit.jsonl'), 'utf8');
    const run = await runGateWithCorrections({
      dir, runContext: RC, secrets: SECRETS, requestDir: tmp(),
      runCorrection: async ({ requestFile }) => { fixFlagged(dir, requestFile); attack(dir); return { status: 'OK' }; }
    });
    assert.equal(run.status, 'INVALID', label);
    assert.equal(run.report.attempts[0].outcome, 'REJECTED', label);
    assert.ok(run.report.attempts[0].rejectedBecause.length > 0, label);
    for (const [file, text] of Object.entries(before)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), text, `${label}: ${file} restored`);
    assert.equal(fs.readFileSync(path.join(dir, 'audit', 'browser-audit.jsonl'), 'utf8'), audit, `${label}: audit restored`);
    assert.match(run.report.stopReason, /rejected and the original artifacts were restored/);
  }
});

test('correction: a failed session is rejected; credential-class leaks are quarantined and never sent to a correction session', async () => {
  const dir = sample();
  leakEmail(dir);
  const failed = await runGateWithCorrections({ dir, runContext: RC, secrets: SECRETS, requestDir: tmp(), runCorrection: async ({ requestFile }) => { fixFlagged(dir, requestFile); return { status: 'FAILED', reason: `crashed near ${LEAK_EMAIL}` }; } });
  assert.equal(failed.status, 'INVALID');
  assert.equal(failed.report.attempts[0].outcome, 'REJECTED');
  assert.ok(!JSON.stringify(failed.report).includes(LEAK_EMAIL), 'a session failure reason is redacted before it is recorded');

  const secretDir = sample();
  mutate(secretDir, 'requirements.json', (v) => { v.requirements[0].description = `The password is ${SECRET}`; });
  let calls = 0;
  const secret = await runGateWithCorrections({ dir: secretDir, runContext: RC, secrets: SECRETS, runCorrection: async () => { calls += 1; return { status: 'OK' }; } });
  assert.equal(calls, 0, 'a leaked credential is never "corrected"');
  assert.equal(secret.status, 'INVALID');
  assert.match(secret.report.stopReason, /credential-class secret detected: quarantined/);
  assert.equal(secret.report.errors[0].detection, 'configured-secret');
});

test('fingerprint: only protected fields are compared, so legitimate text corrections are not blocked', () => {
  const dir = sample();
  const before = protectedFingerprint(dir);
  mutate(dir, 'requirements.json', (v) => { v.requirements[0].description = 'Reworded safely.'; });
  mutate(dir, 'manual-execution-results.json', (v) => { v.executions[0].actualResult = 'Different wording, same outcome.'; });
  assert.deepEqual(compareFingerprints(before, protectedFingerprint(dir)), []);
  mutate(dir, 'manual-execution-results.json', (v) => { v.executions[0].startedAt = '2030-01-01T00:00:00.000Z'; });
  assert.ok(compareFingerprints(before, protectedFingerprint(dir)).length > 0, 'timestamps are protected');
});

// ----------------------------------------------------------------------------------------- the CI failure, reproduced
test('regression of the CI failure: three redacted files are reported with rule and field; the old format is reconstructable', () => {
  const dir = sample();
  leakEmail(dir);
  mutate(dir, 'manual-test-cases.json', (v) => { v.testCases[0].preconditions = ['Use 9876543210 as the rider']; });
  mutate(dir, 'manual-execution-results.json', (v) => { v.executions[0].actualResult = `The page greeted ${LEAK_EMAIL}`; });
  const report = sanitizeDirectory({ dir, secretValues: SECRETS });
  assert.deepEqual([...report.redactedFiles].sort(), ['manual-execution-results.json', 'manual-test-cases.json', 'requirements.json']);

  const errors = validateManualStage({ dir, runContext: RC, requireQuarantine: true }).errors.filter((e) => /required redaction/.test(e));
  assert.equal(errors.length, 3);
  assert.ok(errors.some((e) => /^requirements\.json: required redaction before upload .*email at \$\.requirements\[0\]\.description/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /manual-test-cases\.json.*phone at \$\.testCases\[0\]\.preconditions\[0\]/.test(e)));
  assert.ok(!errors.join('\n').includes(LEAK_EMAIL));

  // An artifact set from before provenance existed (file names only): the markers still locate the field and rule.
  const old = JSON.parse(fs.readFileSync(path.join(dir, 'sanitization-report.json'), 'utf8'));
  delete old.findings;
  fs.writeFileSync(path.join(dir, 'sanitization-report.json'), JSON.stringify(old));
  const diagnosis = diagnoseRedactions(dir);
  assert.ok(diagnosis.limitations.some((l) => /predates detection provenance/.test(l)));
  const row = (file, category) => diagnosis.rows.find((r) => r.file === file && r.category === category);
  assert.equal(row('requirements.json', 'email').path, '$.requirements[0].description');
  assert.equal(row('requirements.json', 'email').verdict, 'UNKNOWN', 'an e-mail redaction cannot be called genuine or false without human review');
  assert.equal(row('manual-test-cases.json', 'phone').path, '$.testCases[0].preconditions[0]');
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'scripts', 'diagnose-redaction.js'), '--dir', dir], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Original values are not recoverable/);
  assert.ok(!cli.stdout.includes(LEAK_EMAIL));
});

test('scanner: finds JSON-path locations for strings, numbers and keys, and never returns text', () => {
  const found = scanFileText(JSON.stringify({ a: { list: [{ note: `x ${LEAK_EMAIL}` }] }, n: 9876543210, [LEAK_EMAIL]: 'k' }), 'x.json');
  assert.deepEqual(found.map((f) => `${f.category}@${f.path}`).sort(), ['email@$.<key>', 'email@$.a.list[0].note', 'phone@$.n']);
  assert.ok(found.every((f) => !JSON.stringify(f).includes(LEAK_EMAIL)));
});

// ----------------------------------------------------------------------------------------- 8/9/10. status vocabulary + workflow wiring
const job = (result, outputs) => ({ result, outputs });
const FULL = {
  'validate-issue': job('success', { valid: 'true' }), 'environment-preflight': job('success', { ok: 'true' }), 'claude-connectivity': job('success', { ok: 'true', status: 'PASS' }),
  'browser-connectivity': job('success', { ok: 'true' }), 'manual-testing-agent': job('success', { status: 'OK' }), 'validate-manual-artifacts': job('success', { valid: 'true' }),
  'automation-generation-agent': job('success', { valid: 'true' }), 'automation-execution': job('success', {}), 'review-agent': job('success', {})
};
const statuses = (needs, opts) => Object.fromEntries(Object.keys(FULL).map((id) => [id, resolveStatus(id, needs, opts)]));

test('status: a green Claude job with pending credentials is PENDING_CONFIGURATION and everything after it is BLOCKED', () => {
  const needs = {
    ...FULL, 'claude-connectivity': job('success', { ok: 'false', status: 'PENDING_CONFIGURATION' }), 'browser-connectivity': job('success', { ok: 'true' }),
    'manual-testing-agent': job('skipped'), 'validate-manual-artifacts': job('skipped'), 'automation-generation-agent': job('skipped'), 'automation-execution': job('skipped'), 'review-agent': job('skipped')
  };
  const s = statuses(needs);
  assert.equal(s['claude-connectivity'], 'PENDING_CONFIGURATION');
  assert.equal(s['browser-connectivity'], 'PASSED');
  for (const id of ['manual-testing-agent', 'validate-manual-artifacts', 'automation-generation-agent', 'automation-execution', 'review-agent']) assert.equal(s[id], 'BLOCKED', id);
  const body = renderComment({ issueNumber: 3, runId: '46594267005', repository: 'acme/onezae', needs, outRoot: tmp() });
  assert.match(body, /\| Claude connectivity \| 🟡 PENDING_CONFIGURATION \|/);
  assert.match(body, /\| Manual testing agent \| ⛔ BLOCKED \|/);
});

test('status: invalid manual artifacts are INVALID (not "failed" or "passed") and block the downstream stages', () => {
  const needs = { ...FULL, 'validate-manual-artifacts': job('failure', { valid: 'false' }), 'automation-generation-agent': job('skipped'), 'automation-execution': job('skipped'), 'review-agent': job('skipped') };
  const s = statuses(needs);
  assert.equal(s['validate-manual-artifacts'], 'INVALID');
  assert.equal(s['manual-testing-agent'], 'PASSED');
  assert.deepEqual(['automation-generation-agent', 'automation-execution', 'review-agent'].map((id) => s[id]), ['BLOCKED', 'BLOCKED', 'BLOCKED']);
  assert.equal(resolveStatus('manual-testing-agent', { ...FULL, 'manual-testing-agent': job('success', { status: 'INVALID', gate: 'INVALID' }) }), 'INVALID', 'the local gate marks the stage INVALID');
  assert.equal(resolveStatus('manual-testing-agent', { ...FULL, 'manual-testing-agent': job('success', { status: 'TIMEOUT' }) }), 'FAILED');
});

test('status: stages skipped on purpose are NOT_EXECUTED, not blocked', () => {
  const needs = { ...FULL, 'manual-testing-agent': job('skipped'), 'validate-manual-artifacts': job('skipped'), 'automation-generation-agent': job('skipped'), 'automation-execution': job('skipped'), 'review-agent': job('skipped') };
  const preflight = statuses(needs, { stopAfter: 'preflight' });
  assert.deepEqual(['manual-testing-agent', 'validate-manual-artifacts', 'review-agent'].map((id) => preflight[id]), ['NOT_EXECUTED', 'NOT_EXECUTED', 'NOT_EXECUTED']);
  const manual = statuses({ ...needs, 'manual-testing-agent': FULL['manual-testing-agent'], 'validate-manual-artifacts': FULL['validate-manual-artifacts'] }, { stopAfter: 'manual' });
  assert.deepEqual(['manual-testing-agent', 'validate-manual-artifacts', 'automation-generation-agent', 'review-agent'].map((id) => manual[id]), ['PASSED', 'PASSED', 'NOT_EXECUTED', 'NOT_EXECUTED']);
  const body = renderComment({ issueNumber: 3, runId: '1', repository: 'acme/onezae', needs: { ...needs }, outRoot: tmp(), stopAfter: 'preflight' });
  assert.match(body, /\| Independent review agent \| ⏭️ NOT_EXECUTED \|/);
});

test('comment: invalid manual artifacts are withheld from the comment and only the safe report is read', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'manual-report'), { recursive: true });
  writeJ(path.join(root, 'manual-report'), 'artifact-manifest.json', { validation: { passed: false, errors: ['requirements.json: required redaction before upload (the agent wrote sensitive content: email at $.requirements[0].description)'], warnings: [] } });
  const body = renderComment({ issueNumber: 3, runId: '1', repository: 'acme/onezae', needs: { ...FULL, 'validate-manual-artifacts': job('failure', { valid: 'false' }) }, outRoot: root });
  assert.match(body, /failed validation/);
  assert.match(body, /email at \$\.requirements\[0\]\.description/);
  assert.ok(!/MTC-LOGIN/.test(body));
});

test('claude-connectivity without credentials: exit 0 but the job summary and an annotation say PENDING_CONFIGURATION', () => {
  const dir = tmp();
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'), GITHUB_OUTPUT: path.join(dir, 'output.txt') };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AI_QA_AUTH_METHOD']) delete env[key];
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'scripts', 'claude-connectivity.js'), '--out', path.join(dir, 'claude.json')], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Claude connectivity: PENDING_CONFIGURATION[\s\S]*Nothing was verified/);
  assert.match(r.stdout, /::warning::Claude connectivity is PENDING_CONFIGURATION/);
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), /status=PENDING_CONFIGURATION/);
});

// ---- workflow wiring
const wf = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
const stepsOf = (id) => wf.jobs[id].steps;
const byName = (id, re) => stepsOf(id).find((s) => re.test(s.name || ''));

test('workflow: downstream agents run only on genuinely valid manual artifacts, and invalid ones are never published as validated', () => {
  for (const id of ['automation-generation-agent']) assert.match(String(wf.jobs[id].if), /needs\.validate-manual-artifacts\.outputs\.valid == 'true'/);
  assert.deepEqual(wf.jobs['automation-execution'].needs, ['validate-issue', 'validate-manual-artifacts', 'automation-generation-agent']);
  assert.match(String(wf.jobs['automation-execution'].if), /needs\.automation-generation-agent\.outputs\.valid == 'true'/);
  const validate = stepsOf('validate-manual-artifacts');
  const run = validate.find((s) => s.id === 'validate');
  assert.match(run.run, /validate-artifacts\.js --stage manual --finalize/);
  assert.equal(run['continue-on-error'], true);
  const approved = byName('validate-manual-artifacts', /Upload validated manual artifacts/);
  assert.equal(approved.with.name, 'ai-qa-manual-validated');
  assert.match(String(approved.if), /steps\.validate\.outcome == 'success'/, 'the approved-input artifact exists only after a successful validation');
  const report = byName('validate-manual-artifacts', /Upload the validation report/);
  assert.equal(report.with.name, 'ai-qa-manual-validation-report');
  assert.ok(!/ai-qa-out\/manual\/requirements/.test(report.with.path), 'the report contains no artifact content');
  const fail = validate[validate.length - 1];
  assert.match(String(fail.if), /steps\.validate\.outcome != 'success'/);
  assert.match(fail.run, /exit 1/, 'the final failure step is intact');
  // Nothing consumed downstream is the unvalidated raw artifact.
  for (const id of ['automation-generation-agent', 'automation-execution', 'review-agent', 'publish-results']) {
    for (const s of stepsOf(id)) if (s.uses && /download-artifact/.test(s.uses)) assert.notEqual(s.with.name, 'ai-qa-manual-raw', `${id} must not consume the raw artifact`);
  }
});

test('workflow: the publish job never requests artifacts of stages that did not run', () => {
  const downloads = stepsOf('publish-results').filter((s) => s.uses && /download-artifact/.test(s.uses));
  const unconditional = downloads.filter((s) => !s.if).map((s) => s.with.name || s.with.pattern);
  // Job 1 always runs for an authorised trigger and always uploads its verdict, so those two artifacts always exist.
  assert.deepEqual(unconditional, ['ai-qa-issue-context', 'ai-qa-issue-validation'], 'only the always-present issue artifacts are downloaded unconditionally');
  const guard = (name) => String(downloads.find((s) => (s.with.name || s.with.pattern) === name).if);
  assert.match(guard('ai-qa-automation'), /needs\.automation-generation-agent\.result != 'skipped'/);
  assert.match(guard('ai-qa-execution'), /needs\.automation-execution\.result != 'skipped'/);
  assert.match(guard('ai-qa-review'), /needs\.review-agent\.result != 'skipped'/);
  assert.match(guard('ai-qa-manual-validated'), /needs\.validate-manual-artifacts\.outputs\.valid == 'true'/);
  assert.match(guard('ai-qa-manual-validation-report'), /needs\.validate-manual-artifacts\.result != 'skipped'/);
  assert.match(String(wf.jobs['publish-results'].steps.find((s) => /Publish the issue comment/.test(s.name)).env.AI_QA_STOP_AFTER), /stop_after/);
  const review = stepsOf('review-agent').find((s) => s.with && s.with.name === 'ai-qa-execution');
  assert.match(String(review.if), /needs\.automation-execution\.result != 'skipped'/);
});

test('workflow: optional phone references reach only the manual agent, the quarantine and the validator', () => {
  const holders = Object.entries(wf.jobs).flatMap(([id, j]) => j.steps.filter((s) => s.env && 'QA_RIDER_PHONE' in s.env).map((s) => `${id}:${s.name}`));
  assert.deepEqual(holders, ['manual-testing-agent:Run the manual testing agent', 'manual-testing-agent:Sanitise before upload (redact secrets/PII, drop forbidden files)', 'validate-manual-artifacts:Validate, render reports and build the manifest']);
});

test('limits and policy: the correction session has no browser, a hard budget and read-only evidence', () => {
  const limits = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'), 'utf8'));
  assert.equal(limits.maxArtifactCorrectionAttempts, 2);
  assert.ok(limits.stages.manualCorrection.maxBudgetUsd <= 1 && limits.stages.manualCorrection.maxTurns <= 20);
  const { stagePolicy, buildInvocation } = require('../lib/claude-runner');
  const policy = stagePolicy('manualCorrection', { toolPrefix: 'mcp__playwright__', browserMode: 'playwright-mcp' });
  assert.ok(!policy.allow.some((t) => /browser_|mcp__/.test(t)), 'no browser tool');
  assert.ok(policy.deny.includes('Edit(./ai-qa-out/manual/audit/**)') && policy.deny.includes('Write(./ai-qa-out/manual/screenshots/**)'));
  const inv = buildInvocation({ stage: 'manualCorrection', limits, browserMode: 'none', settingsFile: 'x.json' });
  assert.ok(inv.args.join(' ').includes('Edit(./ai-qa-out/manual/audit/**)'), 'the policy is passed to claude as a disallow list');
  assert.ok(!inv.args.includes('--mcp-config'));
});
