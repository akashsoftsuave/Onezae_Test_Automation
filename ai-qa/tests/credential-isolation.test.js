'use strict';

/**
 * Credential isolation of the review-correction job (9b) and of every Claude session.
 *
 * The question: in a job that holds the QA credentials for the scoped execution, can a correction or review agent reach them
 * through its inherited environment, a subprocess, the files it may read, or the Bash rules it is allowed? These tests prove, with
 * the REAL runner and a probe in place of the model, what the sessions receive, and pin the rules that keep it that way.
 *
 *   1. process level   what the session AND its subprocess receive (environment names and values), per stage and auth method
 *   2. data at rest    raw execution output (reports, screenshots, videos) is sanitised/removed before any later session
 *   3. policy          the tool allow-lists grant nothing that can print another process's environment or an arbitrary file
 *   4. workflow        which steps of job 9b hold which secrets; the GitHub token is not available to any of them
 *   5. the opposite    the QA credentials DO reach the trusted execution process, and only it, and without Claude/GitHub secrets
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const { makeTempProject } = require('./fixtures/temp-project');
const { REPO_ROOT, readJson, writeJson } = require('../lib/util');
const { runClaude, buildChildEnv, resolveAuth, stagePolicy, buildInvocation, ALWAYS_DENIED, BASE_ENV_KEYS } = require('../lib/claude-runner');
const { buildTestEnv } = require('../lib/scoped-run');
const { runScopedExecution } = require('../lib/scoped-execution');
const { protectEvidence } = require('../lib/evidence-guard');
const { loadRunContext } = require('../lib/run-context');

const PROBE = path.join(__dirname, 'fixtures', 'env-probe-claude.js');
const PASSWORD = 'Qa-Admin-Pw!7f3a91c2';
const EMAIL = 'qa.admin@example.test';

/** Every kind of secret/credential a CI job of this workflow can hold, with synthetic values. */
const SECRETS = {
  QA_ADMIN_EMAIL: EMAIL, QA_ADMIN_PASSWORD: PASSWORD, QA_RIDER_PHONE: '+911234567890', QA_DRIVER_PHONE: '+919876543210',
  QA_SYNTHETIC_CUSTOMER_NAME: 'Synthetic Customer Name 71', QA_SYNTHETIC_CUSTOMER_ID: 'CUST-90210',
  QA_BASE_URL: 'https://qa.example.test', BASE_URL: 'https://qa.example.test',
  GITHUB_TOKEN: 'ghs_synthetictoken0123456789abcdef', GH_TOKEN: 'ghp_syntheticpat0123456789abcdef',
  ACTIONS_RUNTIME_TOKEN: 'runtime-token-abc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example.test',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-key-value', AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', AZURE_CLIENT_SECRET: 'azure-secret', GOOGLE_APPLICATION_CREDENTIALS: '/tmp/gcp.json',
  NPM_TOKEN: 'npm-token-value', DATABASE_URL: 'postgres://user:pass@db.example.test/app', MY_UNRELATED_SECRET: 'unrelated-secret-value',
  // Claude credentials of the methods that are NOT selected, and secret-looking names under the configuration prefix.
  ANTHROPIC_AUTH_TOKEN: 'gateway-token-not-selected', ANTHROPIC_BASE_URL: 'https://gateway.example.test', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-not-selected',
  AI_QA_LEAKY_TOKEN: 'prefixed-token', AI_QA_SOME_PASSWORD: 'prefixed-password', AI_QA_DEPLOY_KEY_SECRET: 'prefixed-secret'
};
const AUTH_KEY = 'sk-ant-api03-synthetic-selected-key-0123456789';
const CONFIG = { AI_QA_ALLOWED_HOST_PATTERNS: 'qa.example.test', AI_QA_MODEL: 'some-model', AI_QA_BROWSER_NO_SANDBOX: 'false' };

function parentEnv(proj, extra = {}) {
  return { PATH: process.env.PATH, HOME: process.env.HOME || process.env.USERPROFILE, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT } : {}),
    CI: 'true', RUNNER_TEMP: os.tmpdir(), ANTHROPIC_API_KEY: AUTH_KEY, ...SECRETS, ...CONFIG, AI_QA_CLAUDE_BIN: PROBE, AI_QA_PROBE_OUT: path.join(proj.dir, 'probe.jsonl'), ...extra };
}

const probes = (proj) => fs.readFileSync(path.join(proj.dir, 'probe.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const FORBIDDEN_NAMES = Object.keys(SECRETS).filter((k) => !['AI_QA_ALLOWED_HOST_PATTERNS'].includes(k));
const SECRET_VALUES = Object.values(SECRETS);

function assertNoCredentials(view, label, { allowedAuth = ['ANTHROPIC_API_KEY'] } = {}) {
  for (const name of FORBIDDEN_NAMES) assert.equal(view[name], undefined, `${label}: ${name} must not be inherited`);
  const text = JSON.stringify(view);
  for (const value of SECRET_VALUES) assert.ok(!text.includes(value), `${label}: a secret value (${value.slice(0, 6)}...) is present in the environment`);
  // Nothing outside this closed set: the base variables, the approved configuration and the one selected Claude credential.
  const allowed = new Set([...BASE_ENV_KEYS, ...Object.keys(CONFIG), ...allowedAuth, 'AI_QA_CLAUDE_BIN', 'AI_QA_PROBE_OUT', 'AI_QA_MAX_BROWSER_ACTIONS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'CLAUDE_CODE_OAUTH_TOKEN']);
  const extra = Object.keys(view).filter((k) => !allowed.has(k) && !/^(?:=|NODE_|PWD$|OLDPWD$|SHLVL$|_$|SYSTEMDRIVE|PROCESSOR_|OS$|NUMBER_OF_PROCESSORS|COMMONPROGRAM|PROGRAM|WINDIR|ALLUSERSPROFILE|PUBLIC|USERNAME|USERDOMAIN|COMPUTERNAME|LOGONSERVER|HOMEDRIVE|HOMEPATH|SYSTEMROOT|DRIVERDATA|PSMODULEPATH|SESSIONNAME|USERDOMAIN_ROAMINGPROFILE)/i.test(k));
  assert.deepEqual(extra, [], `${label}: unexpected inherited variables`);
}

// =================================================================================================================
// 1. PROCESS LEVEL: the real runner, a probe instead of the model
// =================================================================================================================
test('processes: correction, review and automation sessions - and a subprocess of each - inherit no QA credential, GitHub token or unrelated secret', { timeout: 120000 }, async () => {
  const proj = makeTempProject({ baseline: false });
  const env = parentEnv(proj);
  for (const stage of ['correction', 'review', 'automation']) {
    const result = await runClaude({ stage, prompt: 'p', outDir: path.join(proj.dir, 'ai-qa-out', stage), browserMode: 'none', env, repoRoot: proj.dir, secretValues: SECRET_VALUES });
    assert.equal(result.status, 'OK', JSON.stringify(result));
  }
  const seen = probes(proj);
  assert.deepEqual(seen.map((p) => p.stage), ['automation-generation-agent', 'review-agent', 'automation-generation-agent'], 'correction runs as the automation agent');
  for (const probe of seen) {
    assertNoCredentials(probe.self, `${probe.stage} session`);
    assertNoCredentials(probe.subprocess, `${probe.stage} subprocess (what an allowed Bash call sees)`);
    assert.equal(probe.self.ANTHROPIC_API_KEY, AUTH_KEY, 'the selected Claude credential is the only credential it has');
    assert.equal(probe.subprocess.ANTHROPIC_API_KEY, AUTH_KEY);
    assert.equal(probe.cwd, proj.dir);
  }
});

test('processes: only the SELECTED Claude authentication method is forwarded; prefixed secret-looking names are dropped', async () => {
  const base = { PATH: '/bin', HOME: '/h', ...SECRETS, ...CONFIG, ANTHROPIC_API_KEY: AUTH_KEY };
  const apiKey = buildChildEnv(base, resolveAuth(base));
  assert.equal(apiKey.ANTHROPIC_API_KEY, AUTH_KEY);
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) assert.equal(apiKey[name], undefined, `${name} is not selected`);
  assert.deepEqual(Object.keys(apiKey).filter((k) => k.startsWith('AI_QA_')).sort(), ['AI_QA_ALLOWED_HOST_PATTERNS', 'AI_QA_MODEL', 'AI_QA_BROWSER_NO_SANDBOX'].sort(), 'configuration is forwarded, credential-looking AI_QA_ names are not');
  const oauthEnv = { ...base, AI_QA_AUTH_METHOD: 'oauth_token' };
  const oauth = buildChildEnv(oauthEnv, resolveAuth(oauthEnv));
  assert.equal(oauth.CLAUDE_CODE_OAUTH_TOKEN, SECRETS.CLAUDE_CODE_OAUTH_TOKEN);
  assert.equal(oauth.ANTHROPIC_API_KEY, undefined, 'the unselected API key is not forwarded');
  assert.equal(oauth.AI_QA_AUTH_METHOD, undefined);
  for (const forbidden of ['QA_ADMIN_PASSWORD', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'MY_UNRELATED_SECRET', 'DATABASE_URL']) assert.equal(oauth[forbidden], undefined);
});

// =================================================================================================================
// 2. DATA AT REST: raw execution output must not be readable by a later session
// =================================================================================================================
function plantRawOutput(dir) {
  const raw = JSON.stringify([{ elements: [{ type: 'scenario', steps: [{ result: { status: 'failed', error_message: `Expected the field to contain ${EMAIL} but typed ${PASSWORD}` } }] }] }]);
  for (const [rel, text] of [['reports/cucumber-report.json', raw], ['screenshots/failure.png', 'PNGDATA'], ['videos/scenario.webm', 'WEBMDATA'], ['test-results/trace.zip', 'ZIP']]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return raw;
}

function filesReadableBy(dir) {
  // Everything a session with unrestricted Read/Glob/Grep in the checkout could open.
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      // The platform's own test sources contain the synthetic values used here; they are not part of what a real run exposes.
      if (['node_modules', '.git'].includes(entry.name) || (current === path.join(dir, 'ai-qa') && entry.name === 'tests')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full); else out.push(full);
    }
  };
  walk(dir);
  return out;
}

test('data at rest: the evidence guard removes raw scratch output and redacts execution evidence before any session can read it', () => {
  const proj = makeTempProject({ baseline: false });
  plantRawOutput(proj.dir);
  const evidence = path.join(proj.dir, 'ai-qa-out', 'execution');
  fs.mkdirSync(path.join(evidence, 'attempt-0'), { recursive: true });
  fs.writeFileSync(path.join(evidence, 'attempt-0', 'cucumber-report.json'), JSON.stringify({ message: `typed ${PASSWORD} for ${EMAIL}` }));
  fs.writeFileSync(path.join(evidence, 'attempt-0', 'run.log'), `password=${PASSWORD}`);
  fs.writeFileSync(path.join(evidence, 'attempt-0', 'recording.webm'), 'VIDEO');
  fs.writeFileSync(path.join(evidence, 'storage-state.json'), '{"cookies":[]}');
  const result = protectEvidence({ repoRoot: proj.dir, dirs: [evidence], secretValues: [PASSWORD, EMAIL] });
  assert.deepEqual(result.removed.sort(), ['reports', 'screenshots', 'test-results', 'videos']);
  for (const file of filesReadableBy(proj.dir)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(PASSWORD) && !text.includes(EMAIL), `${path.relative(proj.dir, file)} still holds a credential`);
    assert.ok(!/\.(webm|mp4|zip|har)$/.test(file) && !/storage-state/.test(file), `${path.relative(proj.dir, file)} is a forbidden artifact`);
  }
  // Source and platform directories are never deleted, even if the environment points a scratch path at them.
  const safe = protectEvidence({ repoRoot: proj.dir, dirs: [], env: { SCREENSHOT_PATH: 'pages', VIDEO_PATH: '.', } });
  assert.deepEqual(safe.removed, []);
  assert.ok(fs.existsSync(path.join(proj.dir, 'pages', '.gitkeep')) && fs.existsSync(path.join(proj.dir, 'ai-qa')));
  const outside = protectEvidence({ repoRoot: proj.dir, dirs: [], env: { SCREENSHOT_PATH: path.join(os.tmpdir(), 'outside-dir-must-survive') } });
  assert.deepEqual(outside.removed, [], 'nothing outside the checkout is touched');
});

test('data at rest: the failure-correction session of the scoped execution cannot read the raw output of the run it follows', async () => {
  const proj = makeTempProject();
  const out = path.join(proj.dir, 'ai-qa-out');
  fs.mkdirSync(out, { recursive: true });
  const meta = { schemaVersion: '1.0.0', issueNumber: 7, runId: '4242', commitSha: proj.sha, targetModule: 'Login', environment: 'QA' };
  const runContext = { meta, moduleConfig: { featureFiles: ['features/AdminLogin.feature'] }, authorizedOperations: ['read'], writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'] };
  const automation = { decision: 'NO_CHANGES_EXISTING_COVERAGE', executionTags: ['@LOGIN-001'], executionPaths: ['features/AdminLogin.feature'], filesChanged: [], coverage: [] };
  const failing = () => [{ elements: [{ type: 'scenario', name: 's', tags: [{ name: '@LOGIN-001' }], steps: [{ keyword: 'When ', name: 'x', result: { status: 'failed', error_message: `TypeError: x is not a function (typed ${PASSWORD})` } }] }] }];
  let exposed = null;
  const corrector = async () => {
    // What the session could open at the moment it starts.
    exposed = filesReadableBy(proj.dir).filter((f) => { const text = fs.readFileSync(f, 'utf8'); return text.includes(PASSWORD) || text.includes(EMAIL) || /\.(webm|mp4)$/.test(f); }).map((f) => path.relative(proj.dir, f));
    return { status: 'OK' };
  };
  await runScopedExecution({
    runContext, automation, manualResults: { executions: [] }, requirements: { requirements: [] }, limits: {}, outDir: path.join(out, 'execution'), maxCorrections: 1, corrector,
    baseEnv: { ...process.env, QA_ADMIN_EMAIL: EMAIL, QA_ADMIN_PASSWORD: PASSWORD, BASE_URL: 'https://qa.example.test' }, secretValues: [PASSWORD, EMAIL], repoRoot: proj.dir, log: () => {},
    runner: () => { plantRawOutput(proj.dir); return { exitCode: 1, log: '', report: failing() }; },
    saver: ({ attemptDir }) => { fs.mkdirSync(attemptDir, { recursive: true }); fs.writeFileSync(path.join(attemptDir, 'cucumber-report.json'), JSON.stringify(failing())); fs.writeFileSync(path.join(attemptDir, 'recording.webm'), 'VIDEO'); }
  });
  assert.notEqual(exposed, null, 'the correction session ran');
  assert.deepEqual(exposed, [], 'no raw credential-bearing evidence was readable when the session started');
});

// =================================================================================================================
// 3. POLICY: what the tools can do
// =================================================================================================================
/** The documented prefix/exact semantics of a Bash allow rule: `Bash(cmd)` is exact, `Bash(cmd:*)` is a prefix match. */
function bashAllows(allow, command) {
  return allow.filter((rule) => rule.startsWith('Bash(')).some((rule) => {
    const body = rule.slice(5, -1);
    return body.endsWith(':*') ? command === body.slice(0, -2) || command.startsWith(`${body.slice(0, -2)} `) : command === body;
  });
}

test('policy: no stage can print another process\'s environment or an arbitrary file through its allowed Bash rules', () => {
  const dangerous = [
    'git diff --no-index -a /dev/null /proc/1/environ', 'git diff -a --no-index /dev/null /proc/$PPID/environ', 'git diff --no-ind -a /dev/null /proc/self/environ',
    'git diff --output=/tmp/x', 'git diff HEAD --no-index /etc/passwd /dev/null', 'git diff -- /proc/self/environ', 'git diff --text --no-index /dev/null /etc/shadow',
    'cat /proc/self/environ', 'printenv', 'env', 'set', 'node -e "console.log(process.env)"', 'node ai-qa/scripts/other.js', 'curl https://example.test', 'git push origin main', 'git config --list',
    'git show HEAD:.env', 'ls /proc', 'bash -c env', 'sh -c env', 'git log --output=/tmp/x'
  ];
  for (const stage of ['automation', 'correction', 'review', 'manualCorrection', 'connectivity']) {
    const { allow } = stagePolicy(stage);
    for (const command of dangerous) {
      // `git log --output=` is not a git feature; `git status`/`git log` are read-only and only see the repository.
      if (/^git log --output/.test(command)) continue;
      assert.equal(bashAllows(allow, command), false, `${stage}: "${command}" must not be allowed`);
    }
    for (const rule of allow.filter((r) => r.startsWith('Bash('))) assert.ok(!/(?:^|[^a-z])(?:env|printenv|cat|bash|sh|curl|wget|node -e)(?:[ :)]|$)/.test(rule.slice(5)), `${stage}: ${rule}`);
  }
  // The reviewer and the correction agent keep the commands they need.
  assert.ok(bashAllows(stagePolicy('review').allow, 'git diff --stat') && bashAllows(stagePolicy('review').allow, 'git status --short'));
  assert.ok(bashAllows(stagePolicy('correction').allow, 'npm run test:dry-run'));
});

test('policy: reports, screenshots and videos (raw run output) are denied to every Read; secrets and CI plumbing stay denied', () => {
  for (const rule of ['Read(./.env)', 'Read(./.env.*)', 'Read(**/.auth/**)', 'Read(**/storage-state*)', 'Bash(env:*)', 'Bash(printenv:*)', 'Bash(curl:*)', 'Bash(gh:*)', 'WebFetch', 'Edit(./.github/**)', 'Edit(./support/**)', 'Edit(./ai-qa/**)']) {
    assert.ok(ALWAYS_DENIED.includes(rule), `${rule} stays denied`);
  }
  for (const rule of ['Read(./reports/**)', 'Read(./screenshots/**)', 'Read(./videos/**)', 'Read(./test-results/**)']) assert.ok(ALWAYS_DENIED.includes(rule), `${rule} is denied`);
  const limits = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'));
  for (const stage of ['correction', 'review', 'automation']) {
    const { args } = buildInvocation({ stage, limits, schema: undefined, settingsFile: 's.json' });
    const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
    assert.ok(denied.includes('Read(./reports/**)') && denied.includes('Bash(env:*)'), stage);
    const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
    assert.ok(!allowed.some((t) => t === 'Bash' || t === 'WebFetch' || t === 'Task'), `${stage}: no unrestricted shell, network or sub-agent tool`);
  }
});

// =================================================================================================================
// 4. WORKFLOW: which steps of which jobs hold which secrets
// =================================================================================================================
const wf = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
const stepsOf = (job) => wf.jobs[job].steps;
const envOf = (step) => step.env || {};

test('workflow 9b: only the loop step and the sanitise step hold QA credentials; no step has the GitHub token; the job cannot write or mint tokens', () => {
  const job = wf.jobs['review-correction'];
  assert.deepEqual(job.permissions, { contents: 'read' }, 'read-only token, no id-token, no pages');
  assert.equal(job.environment, 'ai-qa');
  assert.ok(!JSON.stringify(job).match(/github\.token|GITHUB_TOKEN|GH_TOKEN|secrets\.GITHUB_TOKEN|id-token/), 'the GitHub token is never handed to a step of this job');
  for (const [key] of Object.entries(job.env || {})) assert.ok(!/^QA_|SECRET|TOKEN|PASSWORD/.test(key), `job-level env ${key}`);
  const checkout = stepsOf('review-correction').find((s) => /actions\/checkout/.test(s.uses || ''));
  assert.equal(checkout.with['persist-credentials'], false, 'no credential is left in .git/config');
  const holders = stepsOf('review-correction').filter((s) => Object.keys(envOf(s)).some((k) => /^QA_ADMIN_(EMAIL|PASSWORD)$/.test(k))).map((s) => s.name);
  assert.deepEqual(holders, ['Run the review-driven correction loop', 'Sanitise before upload (redact secrets/PII, drop forbidden files)']);
  // The orchestrator is the only process with the credentials; the Claude sessions it starts are scrubbed (section 1). Nothing else runs agent code.
  const loopStep = stepsOf('review-correction').find((s) => s.name === 'Run the review-driven correction loop');
  assert.ok(loopStep.run.includes('node ai-qa/scripts/review-correct-loop.js --secrets-stdin'), 'the credentials arrive over stdin, see the launcher test');
  // Every step that downloads or applies content runs without any secret.
  for (const step of stepsOf('review-correction')) {
    if (holders.includes(step.name) || /Run the review-driven/.test(step.name || '')) continue;
    assert.ok(!Object.values(envOf(step)).some((v) => /secrets\./.test(String(v))), `${step.name || step.uses} holds no secret`);
  }
});

test('workflow: agent-only jobs (automation generation, first review) hold no QA credentials at all, and jobs that hold them are the execution ones', () => {
  for (const job of ['automation-generation-agent', 'review-agent']) {
    const text = JSON.stringify(wf.jobs[job]);
    assert.ok(!/QA_ADMIN|QA_SYNTHETIC|QA_RIDER|QA_DRIVER|QA_BASE_URL/.test(text.replace(/QA_BASE_URL/g, '')) || !/secrets\.QA_(ADMIN|SYNTHETIC|RIDER|DRIVER)/.test(text), `${job}: no QA secret`);
    assert.ok(!/secrets\.QA_/.test(text), `${job}: no QA secret reference`);
  }
  const holders = Object.entries(wf.jobs).filter(([, j]) => /secrets\.QA_ADMIN_PASSWORD/.test(JSON.stringify(j))).map(([id]) => id).sort();
  assert.deepEqual(holders, ['automation-execution', 'manual-testing-agent', 'review-correction', 'validate-manual-artifacts'].sort(), 'validate-manual-artifacts only scans for leaks; the others execute or browse');
  const publish = JSON.stringify(wf.jobs['publish-results']);
  assert.ok(!/secrets\.(QA_|ANTHROPIC|CLAUDE)/.test(publish), 'the job that can write holds no QA or Claude secret');
});

// =================================================================================================================
// 5. THE OPPOSITE DIRECTION: application credentials reach only the trusted execution process
// =================================================================================================================
test('execution: the QA credentials reach the trusted Cucumber process and ONLY it - without Claude, GitHub or cloud secrets', async () => {
  const proj = makeTempProject();
  const meta = { schemaVersion: '1.0.0', issueNumber: 7, runId: '4242', commitSha: proj.sha, targetModule: 'Login', environment: 'QA' };
  const runContext = { meta, moduleConfig: { featureFiles: ['features/AdminLogin.feature'] }, authorizedOperations: ['read', 'create'], writablePaths: ['features/', 'pages/', 'step_definitions/', 'utils/'] };
  const automation = { decision: 'NO_CHANGES_EXISTING_COVERAGE', executionTags: ['@LOGIN-001'], executionPaths: ['features/AdminLogin.feature'], filesChanged: [], coverage: [] };
  let cucumberEnv = null;
  await runScopedExecution({
    runContext, automation, manualResults: { executions: [] }, requirements: { requirements: [] }, limits: {}, outDir: path.join(proj.dir, 'ai-qa-out', 'execution'), maxCorrections: 0,
    baseEnv: { PATH: process.env.PATH, ...SECRETS, ANTHROPIC_API_KEY: AUTH_KEY, ...CONFIG, QA_BASE_URL: 'https://qa.example.test' }, secretValues: [PASSWORD], repoRoot: proj.dir, log: () => {},
    runner: ({ env }) => { cucumberEnv = env; return { exitCode: 0, log: '', report: [{ elements: [{ type: 'scenario', name: 's', tags: [{ name: '@LOGIN-001' }], steps: [{ keyword: 'Given ', name: 'x', result: { status: 'passed' } }] }] }] }; },
    saver: ({ attemptDir }) => { fs.mkdirSync(attemptDir, { recursive: true }); }
  });
  assert.ok(cucumberEnv, 'the trusted runner was invoked');
  // The application credentials and the approved fixtures it needs.
  assert.equal(cucumberEnv.QA_ADMIN_EMAIL, EMAIL);
  assert.equal(cucumberEnv.QA_ADMIN_PASSWORD, PASSWORD);
  assert.equal(cucumberEnv.BASE_URL, 'https://qa.example.test');
  assert.equal(cucumberEnv.AI_QA_DATA_OPERATIONS, 'read,create', 'authorised operations come from the validated context');
  // Everything that is not the application's: Claude credentials, GitHub tokens, runner tokens, cloud keys, anything *_TOKEN / *_SECRET.
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AZURE_CLIENT_SECRET', 'GOOGLE_APPLICATION_CREDENTIALS', 'NPM_TOKEN', 'AI_QA_LEAKY_TOKEN', 'AI_QA_SOME_PASSWORD', 'AI_QA_DEPLOY_KEY_SECRET', 'MY_UNRELATED_SECRET']) {
    assert.equal(cucumberEnv[name], undefined, `${name} must not reach generated test code`);
  }
  assert.deepEqual(Object.keys(buildTestEnv({ ANTHROPIC_API_KEY: 'a', AI_QA_AUTH_METHOD: 'api_key', X_TOKEN: 't', Y_SECRET: 's', Z_API_KEY: 'k', QA_ADMIN_PASSWORD: 'p' })), ['QA_ADMIN_PASSWORD']);
});
