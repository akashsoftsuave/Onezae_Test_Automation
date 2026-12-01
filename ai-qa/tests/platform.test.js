'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { authorize } = require('../lib/authorize');
const { isDuplicate } = require('../lib/dedupe');
const { buildManifest } = require('../lib/manifest');
const { REPO_ROOT, readJson } = require('../lib/util');
const { buildSample, META } = require('./fixtures/sample-manual');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-plat-'));
const node = (script, args, options = {}) => spawnSync(process.execPath, [path.join(REPO_ROOT, script), ...args], { encoding: 'utf8', cwd: REPO_ROOT, ...options });

const workflowText = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8');
const workflow = YAML.parse(workflowText);
const jobs = workflow.jobs;
const stepsOf = (job) => jobs[job].steps || [];

// --------------------------------------------------------------------------- workflow structure
test('workflow: triggers are issue opened/labeled and manual dispatch only', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['issues', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.issues.types, ['opened', 'labeled']);
  assert.ok(workflow.on.workflow_dispatch.inputs.issue_number.required);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.stop_after.options, ['preflight', 'manual', 'automation', 'full']);
  assert.ok(!/pull_request_target|workflow_run|issue_comment/.test(workflowText), 'no risky triggers');
  const gate = jobs['validate-issue'].if;
  assert.match(gate, /label.name == 'ai-qa'/);
  assert.match(gate, /contains\(github.event.issue.labels.\*.name, 'ai-qa'\)/);
});

test('workflow: the eleven required jobs exist with the required dependency chain', () => {
  assert.deepEqual(Object.keys(jobs), ['validate-issue', 'environment-preflight', 'claude-connectivity', 'browser-connectivity', 'manual-testing-agent', 'validate-manual-artifacts', 'automation-generation-agent', 'automation-execution', 'review-agent', 'review-correction', 'publish-results']);
  const needs = (j) => [].concat(jobs[j].needs || []);
  assert.deepEqual(needs('environment-preflight'), ['validate-issue']);
  assert.deepEqual(needs('claude-connectivity'), ['validate-issue']);
  assert.ok(needs('browser-connectivity').includes('environment-preflight'));
  for (const dep of ['environment-preflight', 'claude-connectivity', 'browser-connectivity']) assert.ok(needs('manual-testing-agent').includes(dep), dep);
  assert.ok(needs('validate-manual-artifacts').includes('manual-testing-agent'));
  assert.ok(needs('automation-generation-agent').includes('validate-manual-artifacts'));
  assert.ok(needs('automation-execution').includes('automation-generation-agent'));
  assert.ok(needs('review-agent').includes('automation-execution'));
  assert.ok(needs('review-correction').includes('review-agent'), 'the correction loop starts from the first review');
  assert.equal(needs('publish-results').length, 10, 'publishing waits for (and reports on) every other job');
  assert.match(jobs['publish-results'].if, /always\(\)/);
  assert.match(jobs['publish-results'].if, /authorized == 'true'/, 'unauthorised users never get a comment');
});

test('workflow: duplicate runs are prevented per issue without cancelling in-flight work', () => {
  assert.match(workflow.concurrency.group, /ai-qa-issue-\$\{\{ github.event.issue.number \|\| github.event.inputs.issue_number \}\}/);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
});

test('workflow: permissions are explicit; only publish-results can write', () => {
  assert.deepEqual(workflow.permissions, {}, 'workflow default is no permissions');
  for (const [id, job] of Object.entries(jobs)) {
    assert.ok(job.permissions && typeof job.permissions === 'object', `${id} declares permissions`);
    assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= (id === 'review-correction' ? 120 : 45), `${id} has a bounded timeout`);
    const writes = Object.entries(job.permissions).filter(([, v]) => v === 'write').map(([k]) => k);
    if (id === 'publish-results') assert.deepEqual(writes.sort(), ['contents', 'issues', 'pull-requests']);
    else assert.deepEqual(writes, [], `${id} is read-only`);
    assert.ok(!('id-token' in job.permissions) && !('pages' in job.permissions), 'no OIDC/Pages');
  }
});

test('workflow: untrusted text is never interpolated into scripts', () => {
  for (const [id, job] of Object.entries(jobs)) {
    for (const step of job.steps) {
      if (step.run) assert.ok(!step.run.includes('${{'), `${id} / ${step.name}: expressions must go through env, not into the script`);
    }
  }
  assert.ok(!/github\.event\.issue\.(body|title)/.test(workflowText), 'issue body/title are fetched as data by a script');
  assert.ok(!/github\.event\.(comment|pull_request)\./.test(workflowText));
  assert.ok(!/head_ref|head\.ref/.test(workflowText));
  assert.ok(!/--dangerously|bypassPermissions|skip-permissions/i.test(workflowText), 'no permission bypass');
});

test('workflow: secrets are confined to the jobs that need them', () => {
  const secretsIn = (job) => [...new Set([...JSON.stringify(jobs[job]).matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))];
  for (const id of ['validate-issue', 'environment-preflight', 'publish-results']) assert.deepEqual(secretsIn(id).filter((s) => s !== 'QA_BASE_URL'), [], `${id} sees no secrets`);
  for (const id of Object.keys(jobs)) {
    const used = secretsIn(id).filter((s) => s !== 'QA_BASE_URL');
    if (used.length > 0) assert.equal(jobs[id].environment, 'ai-qa', `${id} uses secrets, so it must run in the protected environment`);
  }
  for (const id of ['automation-generation-agent', 'review-agent', 'claude-connectivity']) {
    assert.ok(!secretsIn(id).includes('QA_ADMIN_PASSWORD') && !secretsIn(id).includes('QA_ADMIN_EMAIL'), `${id} never sees QA credentials`);
  }
  assert.ok(secretsIn('manual-testing-agent').includes('QA_ADMIN_PASSWORD'));
  assert.ok(secretsIn('manual-testing-agent').includes('ANTHROPIC_API_KEY'));
  assert.ok(!secretsIn('publish-results').includes('ANTHROPIC_API_KEY'));
  for (const line of workflowText.split('\n').filter((l) => /ANTHROPIC_AUTH_TOKEN/.test(l))) {
    assert.match(line, /AI_QA_AUTH_METHOD == 'gateway_token'/, 'a gateway token reaches a step only when the owner selected that method');
  }
});

test('workflow: the publishing job installs nothing and only publishes through the vetted script', () => {
  const runs = stepsOf('publish-results').map((s) => s.run || '').join('\n');
  assert.ok(!/npm (ci|install)/.test(runs));
  assert.match(runs, /ai-qa\/scripts\/publish\.js/);
  assert.ok(!/gh pr merge|gh issue close|--admin|git push --force|-f origin/.test(workflowText), 'never merges, closes or force-pushes');
  const pagesUse = workflowText.match(/deploy-pages|upload-pages-artifact|configure-pages/);
  assert.equal(pagesUse, null, 'nothing is published to GitHub Pages');
});

test('workflow: every consumed artifact is explicitly produced and consumers do not assume local files', () => {
  const uploads = new Set();
  const downloads = [];
  for (const [id, job] of Object.entries(jobs)) {
    for (const step of job.steps) {
      if (step.uses?.startsWith('actions/upload-artifact@')) uploads.add(step.with.name);
      if (step.uses?.startsWith('actions/download-artifact@')) downloads.push({ id, name: step.with.name, pattern: step.with.pattern, optional: step['continue-on-error'] === true });
    }
  }
  for (const d of downloads) {
    if (d.name) assert.ok(uploads.has(d.name), `${d.id} downloads ${d.name}, which nothing uploads`);
    if (d.pattern) assert.ok([...uploads].some((u) => u.startsWith(d.pattern.replace('*', ''))), `${d.id} pattern ${d.pattern}`);
  }
  for (const stage of ['validate-manual-artifacts', 'automation-generation-agent', 'automation-execution', 'review-agent']) {
    assert.ok(downloads.some((d) => d.id === stage && d.name === 'ai-qa-issue-context'), `${stage} downloads the issue context`);
  }
  assert.ok(uploads.has('ai-qa-manual-raw') && uploads.has('ai-qa-manual-validated'), 'raw and validated manual artifacts are separate');
  assert.ok(downloads.filter((d) => d.id === 'automation-generation-agent').every((d) => d.name !== 'ai-qa-manual-raw'), 'agents consume only validated artifacts');
  assert.ok(Object.values(jobs).flatMap((j) => j.steps).filter((s) => s.uses?.startsWith('actions/upload-artifact@')).every((s) => s.with['retention-days'] !== undefined), 'artifact retention is explicit');
});

test('workflow: actions are version-pinned and the Claude CLI is pinned', () => {
  for (const job of Object.values(jobs)) for (const step of job.steps) if (step.uses) assert.match(step.uses, /^actions\/[a-z-]+@v\d+$/, step.uses);
  assert.match(workflow.env.AI_QA_CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
});

test('workflow: the existing CI workflow carries no AI QA wiring (its own Active Rides edits predate the AI QA work)', () => {
  const diff = spawnSync('git', ['diff', '--stat', '--', '.github/workflows/ai-qa-workflow.yml'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(diff.status, 0);
  const existing = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'onezae-playwright.yml'), 'utf8');
  assert.ok(!/ai-qa|AI_QA/.test(existing), 'the original pipeline has no AI QA wiring');
});

test('issue template: carries every required field and the ai-qa label', () => {
  const template = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', 'ai-qa-task.yml'), 'utf8'));
  assert.deepEqual(template.labels, ['ai-qa']);
  const labels = template.body.filter((b) => b.attributes?.label).map((b) => b.attributes.label.toLowerCase());
  for (const required of ['target module', 'feature description', 'acceptance criteria', 'requirement document references', 'application flow references', 'environment', 'testing scope', 'expected deliverables']) {
    assert.ok(labels.includes(required), `field: ${required}`);
  }
  const env = template.body.find((b) => b.attributes?.label === 'Environment');
  assert.deepEqual(env.attributes.options, ['QA']);
  const moduleField = template.body.find((b) => b.attributes?.label === 'Target module');
  assert.ok(moduleField.attributes.options.includes('Login'));
});

test('proof-of-concept issue is parseable and limited to five Login scenarios', () => {
  const bodyFile = path.join(REPO_ROOT, 'ai-qa', 'poc', 'login-poc-issue-body.md');
  const out = tmp();
  const r = node('ai-qa/scripts/parse-issue.js', ['--body-file', bodyFile, '--number', '1', '--author', 'octocat', '--repository', 'acme/onezae', '--run-id', '7', '--sha', 'abcdef1', '--out-dir', out, '--skip-github']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const ctx = readJson(path.join(out, 'issue-context.json'));
  assert.equal(ctx.validation.valid, true, ctx.validation.errors.join());
  assert.equal(ctx.meta.targetModule, 'Login');
  assert.equal(ctx.fields.acceptanceCriteria.length, 5);
  assert.equal(ctx.limits.maxScenarios, 5);
});

// --------------------------------------------------------------------------- authorisation
test('authorisation: write access is required and the optional allow-list narrows it', () => {
  assert.equal(authorize({ actor: 'octocat', permission: 'write' }).authorized, true);
  assert.equal(authorize({ actor: 'octocat', permission: 'admin' }).authorized, true);
  assert.equal(authorize({ actor: 'octocat', permission: 'read' }).authorized, false);
  assert.equal(authorize({ actor: 'octocat', permission: 'none' }).authorized, false);
  assert.equal(authorize({ actor: 'octocat', permission: 'triage' }).authorized, false);
  assert.equal(authorize({ actor: 'octocat', permission: 'write', allowList: 'alice, Octocat' }).authorized, true);
  assert.equal(authorize({ actor: 'mallory', permission: 'admin', allowList: 'alice,bob' }).authorized, false);
  assert.equal(authorize({ actor: '; rm -rf /', permission: 'admin' }).authorized, false);
  assert.equal(authorize({ actor: '', permission: 'admin' }).authorized, false);
  assert.equal(authorize({ actor: 'dependabot[bot]', permission: 'write' }).authorized, true);
});

test('authorisation CLI: fails closed when the permission lookup is impossible', () => {
  const r = node('ai-qa/scripts/authorize-actor.js', [], { env: { ...process.env, AI_QA_ACTOR: 'octocat', AI_QA_REPOSITORY: 'not a repo', GH_TOKEN: '' } });
  assert.match(r.stdout, /DENIED/);
});

// --------------------------------------------------------------------------- validator CLI + gates
test('validate-artifacts CLI: a valid set passes; --finalize renders reports and a verifiable manifest', () => {
  const dir = buildSample(tmp());
  const ok = node('ai-qa/scripts/validate-artifacts.js', ['--stage', 'manual', '--dir', dir, '--no-run-context']);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /manual artifacts: VALID/);

  // --finalize needs a run context for `meta`; provide one under the real location only for this call.
  const ctxDir = path.join(REPO_ROOT, 'ai-qa-out', 'issue');
  const hadContext = fs.existsSync(path.join(ctxDir, 'issue-context.json'));
  assert.equal(hadContext, false, 'test expects a clean ai-qa-out (it is git-ignored scratch space)');
  fs.mkdirSync(ctxDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(ctxDir, 'issue-context.json'), JSON.stringify({ meta: META, limits: { maxScenarios: 5, maxBrowserActions: 120 }, moduleConfig: {}, issue: {}, references: [], validation: { valid: true, errors: [], warnings: [] } }));
    const fin = node('ai-qa/scripts/validate-artifacts.js', ['--stage', 'manual', '--dir', dir, '--finalize']);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    for (const f of ['requirement-analysis.md', 'manual-test-cases.md', 'defect-report.md', 'artifact-manifest.json']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    const verify = node('ai-qa/scripts/verify-manifest.js', ['--dir', dir]);
    assert.equal(verify.status, 0, verify.stdout);
    fs.appendFileSync(path.join(dir, 'defects.json'), ' ');
    assert.equal(node('ai-qa/scripts/verify-manifest.js', ['--dir', dir]).status, 1, 'tampering is detected downstream');
  } finally {
    fs.rmSync(ctxDir, { recursive: true, force: true });
    try { fs.rmdirSync(path.join(REPO_ROOT, 'ai-qa-out')); } catch { /* not empty: leave other scratch output alone */ }
  }
});

test('validate-artifacts CLI: an invalid set fails with precise errors and writes a failed manifest when finalised', () => {
  const dir = buildSample(tmp());
  const file = path.join(dir, 'manual-execution-results.json');
  const results = readJson(file);
  results.executions[0].evidence = [];
  fs.writeFileSync(file, JSON.stringify(results));
  const r = node('ai-qa/scripts/validate-artifacts.js', ['--stage', 'manual', '--dir', dir, '--no-run-context']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ERROR MTC-LOGIN-001: PASS requires browser observation evidence/);
  assert.match(r.stdout, /INVALID \(1 error\(s\)\)/);
  const manifest = buildManifest({ dir, stage: 'manual', meta: META, validation: { passed: false, errors: ['x'], warnings: [] } });
  assert.equal(manifest.validation.passed, false);
});

test('repository layout: the Login module is registered and its files sit in the writable automation areas (they may not exist yet)', () => {
  // The checkout's automation baseline is NOT assumed: on the clean POC branch these files do not exist until the AI QA workflow
  // generates them. What must hold is that the registered paths are exactly where a generated patch is allowed to put them.
  const modules = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
  assert.equal(modules.modules.Login.enabled, true);
  assert.deepEqual(modules.writablePaths, ['features/', 'pages/', 'step_definitions/', 'utils/']);
  const registered = [...modules.modules.Login.featureFiles, ...modules.modules.Login.pageObjects, ...modules.modules.Login.stepDefinitions];
  for (const file of registered) assert.ok(modules.writablePaths.some((prefix) => file.startsWith(prefix)), file);
  assert.deepEqual(modules.modules.Login.featureFiles, ['features/AdminLogin.feature']);
});

test('workflow: opened+labeled double triggers are de-duplicated (dispatch is exempt)', () => {
  assert.match(workflow['run-name'], /issue #${{ github.event.issue.number || github.event.inputs.issue_number }}/);
  const dedupe = stepsOf('validate-issue').find((s) => s.id === 'dedupe');
  assert.ok(dedupe && /github.event_name == 'issues'/.test(dedupe.if));
  assert.equal(jobs['validate-issue'].permissions.actions, 'read');
  assert.match(jobs['validate-issue'].outputs.authorized, /dedupe.outputs.duplicate != 'true'/);
  const fetchStep = stepsOf('validate-issue').find((s) => s.id === 'fetch');
  assert.match(fetchStep.if, /dedupe.outputs.duplicate != 'true'/);
  assert.ok(stepsOf('automation-execution').some((s) => /verify-manifest/.test(s.run || '')), 'execution re-verifies manual artifacts');
});

test('de-duplication: only an earlier, recent, real run for the same issue counts', () => {
  const now = '2026-01-01T10:00:30Z';
  const base = { id: 100, status: 'in_progress', conclusion: null, created_at: '2026-01-01T10:00:00Z', display_title: 'AI QA · issue #7 (opened)' };
  const ask = (runs, extra = {}) => isDuplicate({ runs, currentRunId: 101, currentCreatedAt: now, issueNumber: 7, ...extra });
  assert.equal(ask([base]), true, 'the opened run is still active');
  assert.equal(ask([{ ...base, status: 'completed', conclusion: 'success' }]), true);
  assert.equal(ask([{ ...base, status: 'completed', conclusion: 'skipped' }]), false, 'a run that did nothing does not count');
  assert.equal(ask([{ ...base, status: 'completed', conclusion: 'cancelled' }]), false);
  assert.equal(ask([{ ...base, display_title: 'AI QA · issue #70 (opened)' }]), false, 'issue 70 is not issue 7');
  assert.equal(ask([{ ...base, display_title: 'AI QA · issue #8 (opened)' }]), false);
  assert.equal(ask([{ ...base, display_title: 'AI QA · issue #7 (dispatch)' }]), false, 'a manual recovery run never blocks');
  assert.equal(ask([{ ...base, created_at: '2026-01-01T09:00:00Z' }]), false, 'outside the window (re-label later to re-run)');
  assert.equal(ask([{ ...base, id: 102 }]), false, 'only EARLIER runs make this one a duplicate');
  assert.equal(ask([]), false);
});
