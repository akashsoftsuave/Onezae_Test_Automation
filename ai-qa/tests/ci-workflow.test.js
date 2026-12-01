'use strict';

/** Verification of the hardened existing workflow (.github/workflows/onezae-playwright.yml) and its report sanitiser. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { sanitizeReport, verifySite, publish, buildRedactor } = require('../../.github/scripts/report-safety');
const { REPO_ROOT } = require('../lib/util');
const { makeTempProject } = require('./fixtures/temp-project');
const { startLoginApp, VALID } = require('./fixtures/login-app');

const text = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'onezae-playwright.yml'), 'utf8');
const wf = YAML.parse(text);
const aiQa = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ai-qa-workflow.yml'), 'utf8'));
const tests = wf.jobs['automation-tests'];
const deploy = wf.jobs['deploy-report'];
const stepOf = (job, id) => job.steps.find((s) => s.id === id || s.name === id);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-ci-'));

// ------------------------------------------------------------------ triggers
test('triggers: push and manual dispatch only; publishing stays default-branch-only whatever the push filter is', () => {
  assert.deepEqual(Object.keys(wf.on).sort(), ['push', 'workflow_dispatch']);
  // The team widened the push filter to every branch (b5d4b76). That is acceptable ONLY because the
  // Pages deploy job is gated on the default branch and the tests job has no Pages/OIDC permission.
  assert.ok(Array.isArray(wf.on.push.branches) && wf.on.push.branches.length > 0, 'push has an explicit branch filter');
  const gate = String(deploy.if);
  assert.match(gate, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/, 'deploy is gated on the default branch');
  assert.equal(tests.permissions.pages, undefined, 'the job that runs on every branch cannot publish Pages');
  assert.equal(tests.permissions['id-token'], undefined, 'the job that runs on every branch has no OIDC token');
});

// ------------------------------------------------------------------ permissions / separation
test('permissions: Pages and OIDC exist only on the deploy job, which has no credentials, checkout or secrets', () => {
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual(tests.permissions, { contents: 'read' });
  assert.equal(tests.environment, undefined, 'the job that runs tests is not a github-pages deployment');
  assert.deepEqual(deploy.permissions, { pages: 'write', 'id-token': 'write' });
  assert.equal(deploy.environment.name, 'github-pages');
  assert.equal(deploy.env, undefined);
  const deployText = JSON.stringify(deploy);
  assert.ok(!/secrets\./.test(deployText), 'no secret is referenced by the deploy job');
  assert.ok(!/QA_|BASE_URL|ONEZAE_/.test(deployText), 'no QA variable reaches the deploy job');
  assert.ok(deploy.steps.every((s) => !/actions\/(checkout|setup-node|download-artifact)/.test(s.uses || '')), 'deploy executes no repository code');
  assert.deepEqual(deploy.steps.filter((s) => s.uses).map((s) => s.uses), ['actions/configure-pages@v5', 'actions/deploy-pages@v4']);
  assert.match(text, /persist-credentials: false/);
});

test('deploy: only from the default branch, still after failed tests, never after cancellation', () => {
  assert.equal(deploy.needs, 'automation-tests');
  assert.match(deploy.if, /!cancelled\(\)/);
  assert.match(deploy.if, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(deploy.if, /needs\.automation-tests\.result != 'skipped'/);
  assert.ok(!/\.outputs\./.test(deploy.if), 'the deploy decision does not depend on job outputs of a job that may have failed');
  assert.ok(!/success\(\)/.test(deploy.if), 'a failed test job must not suppress publication of its (sanitised) report');
  // The Pages artifact only exists when the sanitise+verify step succeeded, so deploy-pages cannot publish anything else.
  const uploadPages = tests.steps.find((s) => (s.uses || '').startsWith('actions/upload-pages-artifact'));
  assert.match(uploadPages.if, /steps\.publish-report\.outputs\.report_ready == 'true'/);
});

// ------------------------------------------------------------------ status accuracy
test('status: nothing masks a test failure or an unreachable application', () => {
  assert.ok(!/continue-on-error/.test(text), 'no continue-on-error anywhere in the workflow');
  const run = stepOf(tests, 'run-tests');
  assert.equal(run.run, 'npm test');
  assert.equal(run['continue-on-error'], undefined);
  const names = tests.steps.map((s) => s.name);
  assert.ok(names.indexOf('Check OneZae application availability') < names.indexOf('Run OneZae automation tests'), 'availability gates the tests');
  for (const name of ['Show generated report files', 'Sanitise report and prepare HTML report site', 'Upload sanitised automation artifacts', 'Upload HTML report site', 'Print test summary']) {
    assert.match(stepOf(tests, name).if, /always\(\)/, `${name} runs after a failure`);
  }
  assert.equal(tests.outputs.tests_outcome, '${{ steps.run-tests.outcome }}');
});

test('availability gate: unreachable => job fails and the tests are skipped; reachable => proceeds (real shell, real servers)', async () => {
  const script = stepOf(tests, 'availability').run.replace('sleep 10', 'sleep 0');
  const servers = [];
  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); servers.push(s); s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); });
  const okUrl = await listen((q, r) => { r.statusCode = q.url === '/login' ? 200 : 404; r.end('ok'); });
  const badGateway = await listen((q, r) => { r.statusCode = 502; r.end('bad'); });
  const closed = 'http://127.0.0.1:9';
  let attempts = 0;
  const flaky = await listen((q, r) => { attempts += 1; r.statusCode = attempts < 3 ? 503 : 200; r.end('x'); });

  const run = (baseUrl) => new Promise((resolve) => {
    const out = path.join(tmp(), 'out');
    fs.writeFileSync(out, '');
    const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { env: { ...process.env, BASE_URL: baseUrl, GITHUB_OUTPUT: out } });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    child.on('close', (code) => resolve({ code, log, output: fs.readFileSync(out, 'utf8') }));
  });
  try {
    const up = await run(okUrl);
    assert.equal(up.code, 0, up.log);
    assert.match(up.output, /reachable=true/);
    for (const [label, url] of [['502', badGateway], ['connection refused', closed], ['empty', '']]) {
      const down = await run(url);
      assert.equal(down.code, 1, `${label}\n${down.log}`);
      assert.ok(!/reachable=true/.test(down.output), label);
      assert.match(down.log, /tests were not started/, label);
    }
    const retried = await run(flaky);
    assert.equal(retried.code, 0, retried.log);
    assert.equal(attempts, 3, 'transient failures are retried before giving up');
  } finally {
    servers.forEach((s) => s.close());
  }
});

// ------------------------------------------------------------------ what is uploaded and published
test('artifacts: only the sanitised copy is uploaded or published; raw media is opt-in and never reaches Pages', () => {
  const uploads = tests.steps.filter((s) => (s.uses || '').startsWith('actions/upload-'));
  const main = uploads.find((s) => s.with.name.startsWith('onezae-automation-artifacts-'));
  assert.equal(main.with.path, 'sanitized/');
  assert.equal(main.with['retention-days'], 14, 'existing retention preserved');
  const media = uploads.find((s) => s.with.name.startsWith('onezae-failure-media-'));
  assert.match(media.if, /vars\.UPLOAD_FAILURE_MEDIA == 'true'/);
  assert.equal(media.with['retention-days'], 14);
  const pages = uploads.find((s) => s.uses.startsWith('actions/upload-pages-artifact'));
  assert.equal(pages.with.path, '_site');
  for (const step of uploads.filter((s) => s !== media)) {
    assert.ok(!/reports\/|screenshots|videos|test-results/.test(String(step.with.path)), `${step.with.name} does not upload raw reports/media`);
  }
  assert.match(stepOf(tests, 'publish-report').run, /report-safety\.js publish/);
  assert.ok(!/cp -R reports|html-report/.test(text.replace(/The raw[\s\S]*?published\./, '')), 'the raw HTML report is not copied to the site');
});

test('hygiene: no expression is interpolated into a script, installs use runtime dependencies only', () => {
  for (const [id, job] of Object.entries(wf.jobs)) for (const step of job.steps) if (step.run) assert.ok(!step.run.includes('${{'), `${id}/${step.name}`);
  assert.equal(stepOf(tests, 'Install dependencies').run, 'npm ci --omit=dev');
  for (const job of Object.values(wf.jobs)) for (const step of job.steps) if (step.uses) assert.match(step.uses, /^actions\/[a-z-]+@v\d+$/);
  assert.equal(wf.concurrency.group, 'onezae-pages', 'runs stay serialised');
});

// ------------------------------------------------------------------ no interference with the AI QA workflow
test('no interference: disjoint triggers, concurrency, artifacts and permissions', () => {
  assert.deepEqual(Object.keys(aiQa.on).sort(), ['issues', 'workflow_dispatch']);
  assert.notEqual(wf.concurrency.group, aiQa.concurrency.group);
  assert.ok(!aiQa.concurrency.group.includes('onezae-pages'));
  // upload-pages-artifact always produces the fixed name "github-pages"; every other artifact must be namespaced.
  const names = (w) => Object.values(w.jobs).flatMap((j) => j.steps).filter((s) => (s.uses || '').includes('upload-'))
    .map((s) => (s.uses.startsWith('actions/upload-pages-artifact') ? 'github-pages' : s.with.name));
  const foreign = names(wf).filter((n) => n !== 'github-pages' && !n.startsWith('onezae-'));
  assert.deepEqual(foreign, [], 'every artifact of the existing workflow is namespaced onezae-* (or the fixed Pages artifact)');
  assert.ok(!names(aiQa).includes('github-pages'));
  assert.ok(names(aiQa).every((n) => n.startsWith('ai-qa-')), 'every AI QA artifact is namespaced ai-qa-*');
  assert.ok(!JSON.stringify(aiQa).match(/deploy-pages|upload-pages-artifact|configure-pages|github-pages/), 'AI QA never touches Pages');
  assert.ok(!/ai-qa|AI_QA|ai_qa/i.test(text), 'the existing workflow has no AI QA wiring');
  const pages = Object.entries(aiQa.jobs).filter(([, j]) => j.permissions && ('pages' in j.permissions || 'id-token' in j.permissions));
  assert.deepEqual(pages, []);
});

// ------------------------------------------------------------------ sanitiser
const CUCUMBER = (embeddings) => [{
  keyword: 'Feature', name: 'Sample', uri: 'features/Sample.feature', id: 'sample', line: 1, tags: [],
  elements: [{ id: 'sample;one', keyword: 'Scenario', type: 'scenario', name: 'Sees jane.doe@corp.in', line: 3, tags: [{ name: '@A', line: 2 }], steps: [{ keyword: 'Then ', name: 'check', line: 4, result: { status: 'failed', duration: 10, error_message: 'Error at https://qa.internal.example.net/dash for jane.doe@corp.in call 9876543210 token sk-ant-api03-abcdefghijklmnop pw Sup3rS3cret!' }, embeddings }] }]
}];

test('sanitiser: media and HTML attachments are removed, plain text kept, secrets/URLs/PII redacted', () => {
  const env = { BASE_URL: 'https://qa.internal.example.net', QA_ADMIN_PASSWORD: 'Sup3rS3cret!', QA_ADMIN_EMAIL: 'qa.admin@corp.in' };
  const { sanitized, stats } = sanitizeReport(CUCUMBER([
    { mime_type: 'image/png', data: 'iVBORw0KGgo=' }, { mime_type: 'video/webm', data: 'AAAA' }, { mime_type: 'text/html', data: '<a href="file:///C:/x.webm">video</a>' }, { mime_type: 'text/plain', data: 'note for qa.admin@corp.in' }
  ]), env);
  const step = sanitized[0].elements[0].steps[0];
  assert.deepEqual(step.embeddings.map((e) => e.mime_type), ['text/plain']);
  assert.equal(stats.removedEmbeddings, 3);
  const dump = JSON.stringify(sanitized);
  for (const leaked of ['Sup3rS3cret!', 'qa.internal.example.net', 'jane.doe@corp.in', 'qa.admin@corp.in', '9876543210', 'sk-ant-api03', 'iVBORw0KGgo']) assert.ok(!dump.includes(leaked), leaked);
  assert.match(step.result.error_message, /\[REDACTED/);
  assert.equal(sanitized[0].elements[0].steps[0].keyword, 'Then ', 'structure is preserved');
  assert.equal(buildRedactor({}).redact('plain text'), 'plain text');
});

test('site verification: generated pages may not embed media or local file links; template assets are exempt', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'assets', 'css'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'css', 'bootstrap.css'), '.x{background:url(data:image/png;base64,AAAA)}');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!-- never open via file:// -->ok');
  assert.deepEqual(verifySite(dir, {}), []);
  fs.writeFileSync(path.join(dir, 'f.html'), '<img src="data:image/png;base64,AAAA">');
  fs.writeFileSync(path.join(dir, 'g.html'), '<a href="file:///C:/tmp/run.webm">v</a>');
  fs.writeFileSync(path.join(dir, 'clip.webm'), 'x');
  fs.mkdirSync(path.join(dir, 'screenshots'));
  fs.writeFileSync(path.join(dir, 'screenshots', 'a.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'h.html'), 'mail jane.doe@corp.in');
  const problems = verifySite(dir, {}).join('\n');
  for (const expected of [/f\.html: embeds binary media/, /g\.html: contains a local file URL/, /clip\.webm: forbidden file type/, /screenshots\/a\.txt: media directory/, /h\.html: contains secret/]) assert.match(problems, expected);
});

test('publish: renders the existing HTML report from sanitised JSON; no report => placeholder; unsafe site => refused', () => {
  const work = tmp();
  fs.mkdirSync(path.join(work, 'reports'));
  fs.writeFileSync(path.join(work, 'reports', 'cucumber-report.json'), JSON.stringify(CUCUMBER([{ mime_type: 'image/png', data: 'iVBORw0KGgo=' }])));
  const env = { ...process.env, BASE_URL: 'https://qa.internal.example.net', QA_ADMIN_PASSWORD: 'Sup3rS3cret!' };
  const summary = publish({ report: 'reports/cucumber-report.json', stage: 'sanitized', site: '_site', env, cwd: work });
  assert.equal(summary.removedEmbeddings, 1);
  assert.ok(fs.existsSync(path.join(work, '_site', 'index.html')));
  assert.ok(fs.existsSync(path.join(work, 'sanitized', 'reports', 'cucumber-report.json')));
  assert.equal(verifySite(path.join(work, '_site'), env).length, 0);
  const html = fs.readdirSync(path.join(work, '_site'), { recursive: true }).filter((f) => /\.html$/.test(f) && !/assets/.test(f)).map((f) => fs.readFileSync(path.join(work, '_site', f), 'utf8')).join('');
  assert.ok(!html.includes('iVBORw0KGgo') && !html.includes('Sup3rS3cret!') && !html.includes('corp.in'));

  const empty = tmp();
  const placeholder = publish({ report: 'reports/cucumber-report.json', stage: 's', site: '_site', note: 'The application was unreachable <script>', env, cwd: empty });
  assert.equal(placeholder.hasReport, false);
  const page = fs.readFileSync(path.join(empty, '_site', 'index.html'), 'utf8');
  assert.match(page, /The application was unreachable &lt;script&gt;/);

  const outside = tmp();
  assert.throws(() => publish({ report: 'r.json', stage: '../escape', site: '_site', env, cwd: outside }), /inside the workspace/);
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, '.github', 'scripts', 'report-safety.js'), 'bogus'], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
});

test('real run: a failing scenario with a screenshot is published WITHOUT the screenshot, video links or QA URL', { timeout: 300000 }, async () => {
  const proj = makeTempProject();
  const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>x</title><label>Email/Username*<input aria-label="Email/Username*"></label><label>Password*<input type="password" aria-label="Password*"></label><p>jane.doe@corp.in</p>'); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, BASE_URL: origin, QA_ADMIN_EMAIL: VALID.email, QA_ADMIN_PASSWORD: VALID.password, ADMIN_LANDING_PATH: '/dashboard', HEADLESS: 'true', CI: 'true', SCREENSHOT_PATH: path.join(proj.dir, 'screenshots'), VIDEO_PATH: path.join(proj.dir, 'videos') };
  try {
    await new Promise((resolve) => {
      const child = spawn(process.execPath, ['support/run-tests-with-report.js', 'features/AdminLogin.feature', '--tags', '@LOGIN-001', '--format', 'summary'], { cwd: proj.dir, env });
      child.on('close', resolve);
    });
  } finally {
    server.close();
  }
  const raw = JSON.parse(fs.readFileSync(path.join(proj.dir, 'reports', 'cucumber-report.json'), 'utf8'));
  const kinds = (r) => r.flatMap((f) => f.elements.flatMap((e) => [...(e.before || []), ...e.steps, ...(e.after || [])].flatMap((s) => (s.embeddings || []).map((x) => x.mime_type))));
  assert.ok(kinds(raw).includes('image/png'), 'precondition: the raw report really embeds a failure screenshot');
  const rawSite = fs.readdirSync(path.join(proj.dir, 'reports', 'html-report', 'features')).map((f) => fs.readFileSync(path.join(proj.dir, 'reports', 'html-report', 'features', f), 'utf8')).join('');
  assert.match(rawSite, /data:image\//, 'precondition: the raw HTML report would have published it');

  const result = spawnSync(process.execPath, [path.join(proj.dir, '.github', 'scripts', 'report-safety.js'), 'publish', '--report', 'reports/cucumber-report.json', '--stage', 'sanitized', '--site', '_site'], { cwd: proj.dir, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sanitized = JSON.parse(fs.readFileSync(path.join(proj.dir, 'sanitized', 'reports', 'cucumber-report.json'), 'utf8'));
  assert.deepEqual(kinds(sanitized), []);
  const pages = fs.readdirSync(path.join(proj.dir, '_site'), { recursive: true }).filter((f) => /\.html$/.test(f) && !/assets/.test(f));
  assert.ok(pages.length >= 2);
  for (const page of pages) {
    const html = fs.readFileSync(path.join(proj.dir, '_site', page), 'utf8');
    assert.ok(!/data:image\/|file:\/\/\//.test(html), page);
    assert.ok(!html.includes(origin), 'the QA origin is not published');
  }
  assert.ok(!fs.readdirSync(path.join(proj.dir, '_site'), { recursive: true }).some((f) => /\.(webm|mp4)$/.test(f)));
});

// ------------------------------------------------------------------ Playwright CLI resolution (regression: `playwright: not found`)
const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8')).packages;
const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

test('dependency tree: exactly one Playwright version, owned by the framework, hoisted as a production package', () => {
  const playwrightEntries = Object.entries(lock).filter(([key]) => /(^|\/)(playwright|playwright-core)$/.test(key));
  const versions = new Set(playwrightEntries.map(([, v]) => v.version));
  assert.equal(versions.size, 1, `all playwright/playwright-core copies must be one version, found: ${[...versions].join(', ')}`);
  const testVersion = lock['node_modules/@playwright/test'].version;
  assert.deepEqual([...versions], [testVersion], 'and it must be the version @playwright/test was built for (browser revision match)');
  for (const key of ['node_modules/playwright', 'node_modules/playwright-core', 'node_modules/@playwright/test']) {
    assert.ok(lock[key], `${key} is hoisted to the root`);
    assert.notEqual(lock[key].dev, true, `${key} must not be dev-only: a dev-only owner of the "playwright" bin name makes npm skip the CLI link under --omit=dev`);
  }
  assert.equal(lock['node_modules/@playwright/mcp'].dev, true, 'MCP stays a dev-only tool');
  assert.ok(!Object.keys(lock).some((k) => /node_modules\/@playwright\/mcp\/node_modules\/playwright/.test(k)), 'MCP has no private (alpha) Playwright copy');
});

test('dependency tree: package.json pins MCP onto the framework Playwright and keeps the runtime dependencies untouched', () => {
  const testVersion = lock['node_modules/@playwright/test'].version;
  assert.deepEqual(pkg.overrides, { '@playwright/mcp': { playwright: testVersion, 'playwright-core': testVersion } });
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@cucumber/cucumber', '@playwright/test', 'dotenv', 'multiple-cucumber-html-reporter']);
  assert.ok(!('playwright' in (pkg.devDependencies || {})) && !('playwright-core' in (pkg.devDependencies || {})));
  // Lock and manifest agree on the AI QA tooling being development-only.
  for (const name of ['@playwright/mcp', '@modelcontextprotocol/sdk', 'ajv', 'ajv-formats', 'zod']) assert.ok(pkg.devDependencies[name], name);
});

test('workflow: the browser install uses the framework CLI, prints its version and can never fetch another Playwright', () => {
  const install = stepOf(tests, 'Install Playwright Chromium').run;
  assert.match(install, /npx --no-install playwright --version/);
  assert.match(install, /npx --no-install playwright install --with-deps chromium/);
  assert.ok(!/npx playwright install/.test(install.replace(/#.*\n/g, '')), 'no bare npx call that could download a different version');
});

test('workflow: the run summary states whether Pages is eligible, so a skipped deploy is explainable', () => {
  const summary = stepOf(tests, 'Print test summary');
  assert.equal(summary.env.REF, '${{ github.ref }}');
  assert.equal(summary.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}');
  assert.match(summary.run, /GitHub Pages \| \$\{PAGES\}/);
  assert.match(summary.run, /NOT deployed: \$\{REF\} is not the default branch/);
});
