'use strict';

/**
 * The credential hand-over (lib/secret-handover.js + the workflow launchers).
 *
 * Why it exists: a process environment (/proc/<pid>/environ) is readable by every process of the same user. The orchestrators that host
 * Claude sessions (the manual stage, the scoped execution, the review-correction loop) are the PARENTS of those sessions, so credentials
 * in their environment are credentials the sessions can read (a bare `Read` rule pre-approves reads outside the working directory, and
 * `cat` / `git diff --no-index` need no allow rule). The workflow therefore starts them WITHOUT the credentials and pipes the values in.
 * See credential-isolation.test.js for the other layers (scrubbed session environment, evidence at rest, tool policy).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { REPO_ROOT, readJson } = require('../lib/util');
const { ALWAYS_DENIED, buildChildEnv } = require('../lib/claude-runner');
const { parseHandover, receiveSecrets, HANDOVER_NAMES } = require('../lib/secret-handover');

const PROBE = path.join(__dirname, 'fixtures', 'env-probe-claude.js');
const ORCHESTRATOR = path.join(__dirname, 'fixtures', 'handover-orchestrator.js');
const EMAIL = 'qa.admin@example.test';
const PASSWORD = 'Qa-Admin-Pw!7f3a91c2';
const QA = { QA_ADMIN_EMAIL: EMAIL, QA_ADMIN_PASSWORD: PASSWORD, QA_RIDER_PHONE: '+911234567890', QA_DRIVER_PHONE: '+919876543210', QA_SYNTHETIC_CUSTOMER_NAME: 'Synthetic Customer 71', QA_SYNTHETIC_CUSTOMER_ID: 'CUST-90210' };
const AUTH_KEY = 'sk-ant-api03-synthetic-selected-key-0123456789';
const wf = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
const stepsOf = (job) => wf.jobs[job].steps;
const b64 = (v) => Buffer.from(v).toString('base64');
const posix = (p) => p.replace(/\\/g, '/');

test('hand-over: the wire format is NAME=base64, only approved names are accepted, empty values are ignored, nothing is read without the flag', () => {
  const text = [`QA_ADMIN_EMAIL=${b64(EMAIL)}`, `QA_ADMIN_PASSWORD=${b64(PASSWORD)}`, 'QA_RIDER_PHONE=', `GITHUB_TOKEN=${b64('ghs_x')}`, `PATH=${b64('/evil')}`, 'garbage', `QA_SYNTHETIC_CUSTOMER_ID=${b64('CUST 1\nline2')}`].join('\n');
  assert.deepEqual(parseHandover(text), { QA_ADMIN_EMAIL: EMAIL, QA_ADMIN_PASSWORD: PASSWORD, QA_SYNTHETIC_CUSTOMER_ID: 'CUST 1\nline2' }, 'tokens and PATH can never be injected through the hand-over');
  const env = {};
  assert.deepEqual(receiveSecrets({ argv: ['--stage', 'x'], env, read: () => { throw new Error('must not read stdin without the flag'); } }), []);
  assert.deepEqual(receiveSecrets({ argv: ['--secrets-stdin'], env, read: () => text }).sort(), ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_SYNTHETIC_CUSTOMER_ID']);
  assert.equal(env.QA_ADMIN_PASSWORD, PASSWORD);
  assert.deepEqual(receiveSecrets({ argv: ['--secrets-stdin'], env: {}, read: () => { throw new Error('closed'); } }), [], 'a missing hand-over yields no credentials, not a crash');
  assert.ok(HANDOVER_NAMES.every((n) => /^QA_/.test(n)) && !HANDOVER_NAMES.some((n) => /TOKEN|ANTHROPIC|GITHUB/.test(n)));
});

test('workflow: every step that hosts agent sessions and holds QA credentials starts its orchestrator WITHOUT them and passes them over stdin', () => {
  const hosts = [];
  for (const [jobId, job] of Object.entries(wf.jobs)) {
    for (const step of job.steps || []) {
      if (!/ai-qa\/scripts\/(?:run-scoped-tests|review-correct-loop|run-stage)\.js/.test(step.run || '')) continue;
      const qa = Object.keys(step.env || {}).filter((k) => /^QA_(ADMIN|RIDER|DRIVER|SYNTHETIC)/.test(k)).sort();
      if (qa.length === 0) {
        // Agent-only steps (automation generation, review) have no QA credential at all.
        assert.ok(!/QA_ADMIN|--secrets-stdin/.test(step.run), `${jobId}: ${step.name}`);
        continue;
      }
      hosts.push(`${jobId} / ${step.name}`);
      const unset = [...step.run.matchAll(/ -u (QA_[A-Z_]+)/g)].map((m) => m[1]).sort();
      assert.deepEqual(unset, qa, `${jobId}: exactly the credentials of the step are removed from the orchestrator's environment`);
      assert.ok(step.run.startsWith('exec env -u '), `${jobId}: exec, so no shell that holds the variables stays behind as a parent`);
      assert.ok(/ --secrets-stdin <<EOF\n/.test(step.run), `${jobId}: the values travel over stdin`);
      const handed = step.run.split('\n').filter((l) => /^QA_[A-Z_]+=\$\(printf '%s' "\$QA_[A-Z_]+" \| base64 -w0\)$/.test(l)).map((l) => l.split('=')[0]).sort();
      assert.deepEqual(handed, qa, `${jobId}: every removed variable is handed over, nothing else`);
      assert.ok(step.run.trim().endsWith('EOF'));
      assert.ok(!/set -x|printenv|^env\s*$/m.test(step.run), 'the launcher never prints variables');
    }
  }
  assert.deepEqual(hosts.sort(), ['automation-execution / Run the scoped scenarios', 'manual-testing-agent / Run the manual testing agent', 'review-correction / Run the review-driven correction loop']);
});

const haveBash = spawnSync('bash', ['-c', 'command -v base64 >/dev/null && echo ok'], { encoding: 'utf8' }).stdout.trim() === 'ok';

test('hand-over (the REAL launcher text in a real shell): the orchestrator starts with NO QA variable, still gets them, and neither a Claude session nor its subprocess can', { timeout: 180000, skip: haveBash ? false : 'bash/base64 not available' }, () => {
  for (const [job, name] of [['review-correction', 'Run the review-driven correction loop'], ['automation-execution', 'Run the scoped scenarios'], ['manual-testing-agent', 'Run the manual testing agent']]) {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-handover-'));
    const result = path.join(out, 'result.json');
    const probeOut = path.join(out, 'probe.jsonl');
    const step = stepsOf(job).find((s) => s.name === name);
    // The workflow's own launcher, with only the script and its stage arguments pointed at the test orchestrator.
    const script = step.run.replace(/node ai-qa\/scripts\/\S+\.js(?: --stage manual)?(?: --browser-mode "\$BROWSER_MODE")?/, `node "${posix(ORCHESTRATOR)}"`);
    const qaNames = Object.keys(step.env || {}).filter((k) => /^QA_(ADMIN|RIDER|DRIVER|SYNTHETIC)/.test(k));
    const env = {
      ...process.env, ...Object.fromEntries(qaNames.map((k) => [k, QA[k]])), GITHUB_TOKEN: 'ghs_synthetictoken0123456789abcdef', MY_UNRELATED_SECRET: 'unrelated-secret-value', ANTHROPIC_API_KEY: AUTH_KEY,
      AI_QA_CLAUDE_BIN: posix(PROBE), AI_QA_PROBE_OUT: posix(probeOut), AI_QA_TEST_REPO_ROOT: posix(REPO_ROOT), AI_QA_TEST_OUT_DIR: posix(out), AI_QA_TEST_RESULT: posix(result), RUNNER_TEMP: os.tmpdir(), BROWSER_MODE: 'controlled-adapter'
    };
    const run = spawnSync('bash', ['-ec', script], { env, encoding: 'utf8', cwd: REPO_ROOT });
    assert.equal(run.status, 0, `${job}: ${run.stdout}${run.stderr}`);
    const seen = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.deepEqual(seen.startedWith, [], `${job}: the orchestrator was STARTED without any QA credential in its environment`);
    assert.deepEqual(seen.received, qaNames.sort(), `${job}: it received exactly its credentials over stdin`);
    if (qaNames.includes('QA_ADMIN_PASSWORD')) assert.deepEqual(seen.afterHandover, { QA_ADMIN_EMAIL: EMAIL, QA_ADMIN_PASSWORD: PASSWORD }, 'trusted code can use them');
    assert.equal(seen.stdinStillOpen, true, `${job}: the hand-over must not close stdin (fd 0)`);
    assert.equal(seen.spawnSyncOk, true, `${job}: a child process spawned after the hand-over works (on Linux a closed fd 0 aborts here with exit 134)`);
    assert.equal(seen.claudeStatus, 'OK');
    const [probe] = fs.readFileSync(probeOut, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const view of [probe.self, probe.subprocess]) {
      for (const k of Object.keys(QA)) assert.equal(view[k], undefined, `${job}: the Claude session must not inherit ${k}`);
      for (const k of ['GITHUB_TOKEN', 'MY_UNRELATED_SECRET']) assert.equal(view[k], undefined, `${job}: ${k}`);
      assert.ok(!JSON.stringify(view).includes(PASSWORD) && !JSON.stringify(view).includes(EMAIL));
    }
    if (qaNames.includes('QA_ADMIN_PASSWORD')) {
      assert.equal(seen.cucumberChild.QA_ADMIN_PASSWORD, PASSWORD, 'the trusted execution process gets the credentials');
      assert.equal(seen.cucumberChild.ANTHROPIC_API_KEY, undefined, 'and not the Claude credential');
    }
  }
});

test('settings: file tools are confined to the working directory in every stage, and the layered denials stay in place', () => {
  for (const name of ['automation', 'review', 'manual', 'browser-probe', 'connectivity']) {
    const settings = readJson(path.join(REPO_ROOT, 'ai-qa', 'claude', `settings.${name}.json`));
    assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true, name);
    assert.equal(settings.enableAllProjectMcpServers, false, name);
  }
  for (const rule of ['Read(//proc/**)', 'Read(//sys/**)', 'Read(//etc/**)', 'Read(//run/**)', 'Bash(*--no-index*)', 'Bash(*/proc/*)', 'Bash(*environ*)']) assert.ok(ALWAYS_DENIED.includes(rule), rule);
});

test('child environment: a credential-looking name under the configuration prefix is never forwarded', () => {
  const env = buildChildEnv({ PATH: '/bin', AI_QA_ALLOWED_HOST_PATTERNS: 'a', AI_QA_X_TOKEN: 't', AI_QA_Y_PASSWORD: 'p', AI_QA_Z_API_KEY: 'k', AI_QA_COOKIE_JAR: 'c', AI_QA_MODEL: 'm' }, { forward: {} });
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('AI_QA_')).sort(), ['AI_QA_ALLOWED_HOST_PATTERNS', 'AI_QA_MODEL']);
});

test('hand-over never closes a standard descriptor (regression: "uv__close: Assertion \'fd > STDERR_FILENO\' failed", exit 134, job 8)', () => {
  const closed = [];
  const original = fs.closeSync;
  fs.closeSync = (fd) => { closed.push(fd); return original(fd); };
  try {
    const env = {};
    const received = receiveSecrets({ argv: ['--secrets-stdin'], env, read: () => `QA_ADMIN_EMAIL=${b64(EMAIL)}\nQA_ADMIN_PASSWORD=${b64(PASSWORD)}\n` });
    assert.deepEqual(received.sort(), ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD']);
    assert.equal(env.QA_ADMIN_PASSWORD, PASSWORD);
  } finally {
    fs.closeSync = original;
  }
  assert.deepEqual(closed, [], 'no descriptor is closed by the hand-over (closing fd 0 frees it for the next pipe, and libuv aborts when that pipe is closed)');
  assert.ok(!/closeSync\s*\(|\.close\s*\(\s*[012]\s*\)/.test(fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'lib', 'secret-handover.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'the module contains no descriptor close at all');
});

test('hand-over (real process): stdin is still open after the hand-over and children spawned afterwards run normally', { skip: !haveBash && 'bash not available' }, () => {
  const script = `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { receiveSecrets } = require(${JSON.stringify(posix(path.join(REPO_ROOT, 'ai-qa', 'lib', 'secret-handover.js')))});
const names = receiveSecrets();
let open = true; try { fs.fstatSync(0); } catch { open = false; }
const child = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ names, open, child: child.stdout, status: child.status }));`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-stdin-')), 'probe.js');
  fs.writeFileSync(file, script);
  const run = spawnSync(process.execPath, [file, '--secrets-stdin'], { input: `QA_ADMIN_EMAIL=${b64(EMAIL)}\n`, encoding: 'utf8' });
  assert.equal(run.status, 0, `exit ${run.status} (134 = the libuv abort): ${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout), { names: ['QA_ADMIN_EMAIL'], open: true, child: 'ok', status: 0 });
});
