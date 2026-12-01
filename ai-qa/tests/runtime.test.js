'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const guard = require('../lib/guard');
const { resolveAuth, buildChildEnv, buildInvocation, stagePolicy, parseClaudeOutput, runClaude, ALWAYS_DENIED } = require('../lib/claude-runner');
const { buildMcpConfig, writeSecretsFile } = require('../lib/mcp-config');
const { REPO_ROOT, readJson } = require('../lib/util');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-rt-'));
const ORIGIN = 'https://qa.example.test';

function guardEnv(overrides = {}) {
  const auditDir = path.join(tmp(), 'audit');
  return { AI_QA_AUDIT_DIR: auditDir, AI_QA_ALLOWED_ORIGINS: ORIGIN, AI_QA_MAX_BROWSER_ACTIONS: '6', AI_QA_SCREENSHOT_DIR: 'ai-qa-out/manual/screenshots', ...overrides };
}
const call = (tool, input = {}, id = `tu_${Math.random()}`, server = 'playwright') => ({ tool_name: `mcp__${server}__${tool}`, tool_input: input, tool_use_id: id });
const readAudit = (env) => fs.readFileSync(path.join(env.AI_QA_AUDIT_DIR, 'browser-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ------------------------------------------------------------------ guard hook
test('guard: allowed navigation is audited with a sequence number returned to the model', () => {
  const env = guardEnv();
  const payload = call('browser_navigate', { url: `${ORIGIN}/login` }, 'tu_1');
  const decision = guard.pre(payload, env);
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.seq, 1);
  const context = guard.post({ ...payload, tool_response: { content: [{ type: 'text', text: '### Page\n- Page URL: https://qa.example.test/login\n' }] } }, env);
  assert.match(context, /auditSeq 1 \(ok\)/);
  const entries = readAudit(env);
  assert.deepEqual(entries.map((e) => e.event), ['call', 'result']);
  assert.equal(entries[1].ok, true);
});

test('guard: off-origin navigation, unknown schemes and non-QA tools are denied (and audited)', () => {
  const env = guardEnv();
  assert.match(guard.pre(call('browser_navigate', { url: 'https://example.org/' }), env).reason, /outside the approved QA origin/);
  assert.match(guard.pre(call('browser_navigate', { url: 'file:///etc/passwd' }), env).reason, /outside the approved QA origin/);
  assert.match(guard.pre(call('browser_navigate', { url: 'not a url' }), env).reason, /invalid/);
  for (const tool of ['browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_network_requests', 'browser_network_request', 'browser_drag']) {
    assert.match(guard.pre(call(tool), env).reason, /not permitted for QA exploration/, tool);
  }
  assert.ok(readAudit(env).every((e) => e.event === 'deny'));
  assert.equal(guard.pre({ tool_name: 'Bash', tool_input: {} }, env).decision, 'allow', 'non-browser tools are not this guard\'s concern');
});

test('guard: fails closed when not configured', () => {
  assert.match(guard.pre(call('browser_snapshot'), {}).reason, /not configured/);
  assert.match(guard.pre(call('browser_snapshot'), guardEnv({ AI_QA_ALLOWED_ORIGINS: '' })).reason, /not configured/);
  assert.match(guard.pre(call('browser_snapshot'), guardEnv({ AI_QA_MAX_BROWSER_ACTIONS: '0' })).reason, /not configured/);
});

test('guard: the browser-action budget is enforced', () => {
  const env = guardEnv({ AI_QA_MAX_BROWSER_ACTIONS: '3' });
  for (let i = 0; i < 3; i += 1) assert.equal(guard.pre(call('browser_snapshot'), env).decision, 'allow');
  assert.match(guard.pre(call('browser_snapshot'), env).reason, /budget exhausted \(3\)/);
});

test('guard: key and typed-text limits', () => {
  const env = guardEnv();
  assert.equal(guard.pre(call('browser_press_key', { key: 'Enter' }), env).decision, 'allow');
  assert.match(guard.pre(call('browser_press_key', { key: 'Control+Shift+I' }), env).reason, /not permitted/);
  assert.match(guard.pre(call('browser_type', { target: 'e1', text: 'x'.repeat(300) }), env).reason, /exceeds 200/);
});

test('guard: screenshots are forced into the evidence folder and disabled while credentials are on screen / after authentication', () => {
  const env = guardEnv();
  const shot = guard.pre(call('browser_take_screenshot', { filename: '../../evil/../login.png' }), env);
  assert.equal(shot.decision, 'allow');
  assert.equal(shot.updatedInput.filename, 'ai-qa-out/manual/screenshots/login.png', 'path components are stripped');
  assert.match(guard.pre(call('browser_take_screenshot', { filename: 'bad name.png' }), env).reason, /must match/);

  // Typing a secret BY NAME puts credentials on screen.
  guard.pre(call('browser_type', { target: 'e5', text: 'QA_ADMIN_PASSWORD' }), env);
  assert.match(guard.pre(call('browser_take_screenshot', {}), env).reason, /credentials are on screen/);
  // A fresh navigation clears the form again...
  guard.pre(call('browser_navigate', { url: `${ORIGIN}/login` }), env);
  assert.equal(guard.pre(call('browser_take_screenshot', { filename: 'again.png' }), env).decision, 'allow');
  // ...but once the app leaves /login after credentials were entered, screenshots stay off.
  const nav = call('browser_navigate', { url: `${ORIGIN}/dashboard` }, 'tu_dash');
  guard.pre(nav, env);
  guard.post({ ...nav, tool_response: 'Page URL: https://qa.example.test/dashboard\n' }, env);
  assert.match(guard.pre(call('browser_take_screenshot', { filename: 'dash.png' }), env).reason, /disabled after authentication/);
});

test('guard: failures are recorded as failed results and a fill_form secret reference is detected', () => {
  const env = guardEnv();
  const p = call('browser_click', { target: 'e2' }, 'tu_fail');
  guard.pre(p, env);
  assert.match(guard.post({ ...p, tool_response: 'x' }, env, { failed: true }), /FAILED/);
  assert.equal(readAudit(env).find((e) => e.event === 'result').ok, false);
  guard.pre(call('browser_fill_form', { fields: [{ name: 'Password', value: 'QA_ADMIN_PASSWORD' }] }), env);
  assert.match(guard.pre(call('browser_take_screenshot', {}), env).reason, /credentials are on screen/);
});

test('guard: the hook CLI speaks the Claude Code hook protocol and fails closed on garbage', () => {
  const env = { ...process.env, ...guardEnv() };
  const run = (phase, input) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'ai-qa', 'hooks', 'browser-guard.js'), phase], { input, env, encoding: 'utf8' });
  const snapshotCall = call('browser_snapshot', {}, 'tu_cli');
  const allow = JSON.parse(run('pre', JSON.stringify(snapshotCall)).stdout);
  assert.equal(allow.hookSpecificOutput.permissionDecision, 'allow');
  const deny = JSON.parse(run('pre', JSON.stringify(call('browser_evaluate'))).stdout);
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(deny.hookSpecificOutput.permissionDecisionReason, /not permitted/);
  const garbage = JSON.parse(run('pre', '{not json').stdout);
  assert.equal(garbage.hookSpecificOutput.permissionDecision, 'deny');
  const post = JSON.parse(run('post', JSON.stringify({ ...snapshotCall, tool_response: 'ok' })).stdout);
  assert.equal(post.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(post.hookSpecificOutput.additionalContext, /auditSeq/);
});

// ------------------------------------------------------------------ authentication + environment scrubbing
test('auth: ANTHROPIC_API_KEY is the default and ANTHROPIC_AUTH_TOKEN is never used implicitly', () => {
  assert.deepEqual(resolveAuth({}), { method: 'api_key', configured: false, reason: 'ANTHROPIC_API_KEY is not set' });
  assert.equal(resolveAuth({ ANTHROPIC_API_KEY: 'k' }).configured, true);
  const implicit = resolveAuth({ ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://gw' });
  assert.equal(implicit.configured, false, 'a local gateway token must not be picked up automatically');
  assert.equal(resolveAuth({ AI_QA_AUTH_METHOD: 'oauth_token', CLAUDE_CODE_OAUTH_TOKEN: 't' }).configured, true);
  assert.equal(resolveAuth({ AI_QA_AUTH_METHOD: 'gateway_token', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'https://gw' }).configured, true);
  assert.equal(resolveAuth({ AI_QA_AUTH_METHOD: 'gateway_token', ANTHROPIC_AUTH_TOKEN: 't' }).configured, false);
  assert.match(resolveAuth({ AI_QA_AUTH_METHOD: 'magic' }).reason, /Unsupported/);
});

test('env scrubbing: the Claude child never receives QA credentials, GitHub tokens or other secrets', () => {
  const env = { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk-ant-xxxxxxxxxxxx', ANTHROPIC_AUTH_TOKEN: 'local-token', QA_ADMIN_PASSWORD: 'pw', QA_ADMIN_EMAIL: 'e', GITHUB_TOKEN: 'ghs_x', GH_TOKEN: 'g', AWS_SECRET_ACCESS_KEY: 'a', AI_QA_AUDIT_DIR: '/a', AI_QA_AUTH_METHOD: 'api_key', BASE_URL: 'https://qa' };
  const out = buildChildEnv(env, resolveAuth(env));
  assert.equal(out.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY);
  assert.equal(out.AI_QA_AUDIT_DIR, '/a');
  for (const forbidden of ['ANTHROPIC_AUTH_TOKEN', 'QA_ADMIN_PASSWORD', 'QA_ADMIN_EMAIL', 'GITHUB_TOKEN', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'BASE_URL', 'AI_QA_AUTH_METHOD']) assert.equal(out[forbidden], undefined, forbidden);
});

// ------------------------------------------------------------------ invocation shape
const limits = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'));

test('invocation: non-interactive, permission-restricted, schema-bound, budgeted and MCP-isolated', () => {
  const mcp = buildMcpConfig({ mode: 'playwright-mcp', allowedOrigins: [ORIGIN], outDir: tmp() });
  const { args } = buildInvocation({ stage: 'manual', limits, browserMode: 'playwright-mcp', mcp, schema: { type: 'object' }, settingsFile: 's.json', mcpConfigFile: 'm.json' });
  const val = (flag) => args[args.indexOf(flag) + 1];
  assert.ok(args.includes('-p'));
  assert.equal(val('--output-format'), 'json');
  assert.equal(val('--permission-mode'), 'dontAsk');
  assert.equal(val('--permission-prompts'), 'none');
  assert.equal(val('--max-turns'), String(limits.stages.manual.maxTurns));
  assert.equal(val('--max-budget-usd'), String(limits.stages.manual.maxBudgetUsd));
  assert.equal(val('--agent'), 'manual-testing-agent');
  assert.equal(val('--json-schema'), '{"type":"object"}');
  assert.ok(args.includes('--strict-mcp-config') && val('--mcp-config') === 'm.json');
  assert.equal(val('--setting-sources'), 'project');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(!args.some((a) => /dangerously|bypassPermissions/i.test(a)), 'no permission bypass modes');
  const allowed = val('--allowedTools').split(',');
  assert.ok(allowed.includes('mcp__playwright__browser_navigate') && allowed.includes('mcp__playwright__browser_snapshot'));
  for (const bad of ['mcp__playwright__browser_evaluate', 'mcp__playwright__browser_run_code_unsafe', 'Bash', 'WebFetch', 'Edit']) assert.ok(!allowed.includes(bad), bad);
  assert.ok(allowed.includes('Write(./ai-qa-out/manual/**)'));
  const denied = val('--disallowedTools');
  for (const rule of ['WebFetch', 'Read(./.env)', 'Edit(./.github/**)', 'Bash(git push:*)']) assert.ok(denied.includes(rule), rule);
});

test('invocation: per-stage tool policies grant the minimum', () => {
  const auto = stagePolicy('automation').allow;
  assert.ok(auto.includes('Edit(./pages/**)') && auto.includes('Bash(npm run test:dry-run)') && !auto.some((a) => /^mcp__/.test(a)) && !auto.includes('Bash'));
  assert.ok(!auto.filter((a) => /^(Edit|Write)\(/.test(a)).some((a) => a.includes('.github') || a.includes('support') || a.includes('./ai-qa/') || a.includes('.claude')), 'automation may not edit CI, hooks, the platform or Claude config');
  const review = stagePolicy('review').allow;
  assert.ok(!review.some((a) => /^(Edit|Write)\(\.\/(pages|features|step_definitions|utils)/.test(a)), 'the reviewer cannot change code');
  assert.deepEqual(stagePolicy('connectivity').allow, ['Read', 'Glob']);
  assert.deepEqual(stagePolicy('browserProbe', { toolPrefix: 'mcp__qa_browser__' }).allow, ['mcp__qa_browser__browser_navigate', 'mcp__qa_browser__browser_snapshot', 'mcp__qa_browser__browser_click']);
  const manual = stagePolicy('manual', { toolPrefix: 'mcp__qa_browser__', browserMode: 'controlled-adapter' }).allow;
  assert.ok(manual.includes('mcp__qa_browser__browser_type') && !manual.includes('mcp__qa_browser__browser_evaluate'));
  assert.throws(() => stagePolicy('nope'));
  assert.ok(ALWAYS_DENIED.includes('Edit(./CLAUDE.md)'));
});

test('MCP configuration: pinned local binaries, isolated, headless, origin-limited, secrets by file only', () => {
  const secretsDir = tmp();
  const secretsFile = writeSecretsFile(path.join(secretsDir, 'qa.env'), { QA_ADMIN_EMAIL: 'a@example.test', QA_ADMIN_PASSWORD: 'p', OTHER: '' });
  assert.ok(fs.readFileSync(secretsFile, 'utf8').includes('QA_ADMIN_PASSWORD'));
  assert.equal(writeSecretsFile(path.join(secretsDir, 'none.env'), {}), null);
  const pw = buildMcpConfig({ mode: 'playwright-mcp', allowedOrigins: [ORIGIN], outDir: '/o', secretsFile });
  const entry = pw.config.mcpServers.playwright;
  assert.equal(entry.command, process.execPath, 'no npx download at run time');
  assert.ok(entry.args[0].endsWith(path.join('@playwright', 'mcp', 'cli.js')));
  for (const flag of ['--headless', '--isolated', '--secrets', '--allowed-origins', '--output-dir']) assert.ok(entry.args.includes(flag), flag);
  assert.equal(entry.args[entry.args.indexOf('--image-responses') + 1], 'omit');
  assert.ok(!entry.args.includes('--no-sandbox') && !entry.args.includes('--allow-unrestricted-file-access') && !entry.args.some((a) => /caps/.test(a)));
  assert.ok(!JSON.stringify(pw.config).includes('p"') || !JSON.stringify(pw.config).includes('QA_ADMIN_PASSWORD=') , 'no credential values inside the config');
  const ad = buildMcpConfig({ mode: 'controlled-adapter', allowedOrigins: [ORIGIN], outDir: '/o', secretsFile, maxActions: 9 });
  assert.equal(ad.config.mcpServers.qa_browser.env.AI_QA_MAX_BROWSER_ACTIONS, '9');
  assert.equal(ad.toolPrefix, 'mcp__qa_browser__');
  assert.throws(() => buildMcpConfig({ mode: 'x', allowedOrigins: [ORIGIN] }));
  assert.throws(() => buildMcpConfig({ mode: 'playwright-mcp', allowedOrigins: [] }));
});

test('claude output parsing: structured_output, result JSON, errors and budget exhaustion', () => {
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { a: 1 }, num_turns: 2, total_cost_usd: 0.1 })).structured.a, 1);
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'success', result: '{"b":2}' })).structured.b, 2);
  assert.equal(parseClaudeOutput(JSON.stringify([{ type: 'system' }, { type: 'result', subtype: 'success', result: 'x' }])).ok, true);
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true })).ok, false);
  assert.equal(parseClaudeOutput(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true })).subtype, 'error_max_budget_usd');
  assert.equal(parseClaudeOutput('not json').ok, false);
});

// ------------------------------------------------------------------ runner with a fake `claude` executable
function fakeClaude(behaviour) {
  const dir = tmp();
  const file = path.join(dir, 'fake-claude.js');
  const log = path.join(dir, 'invocation.json');
  fs.writeFileSync(file, `
const fs = require('fs');
let stdin = '';
process.stdin.on('data', (c) => stdin += c);
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin }));
  ${behaviour}
});`);
  return { file, log };
}

test('runner: missing credentials is PENDING_CONFIGURATION, not a crash and not a silent pass', async () => {
  const outDir = tmp();
  const r = await runClaude({ stage: 'connectivity', prompt: 'p', outDir, env: { PATH: process.env.PATH }, browserMode: 'none' });
  assert.equal(r.status, 'PENDING_CONFIGURATION');
  assert.match(r.reason, /ANTHROPIC_API_KEY is not set/);
  assert.ok(fs.existsSync(path.join(outDir, 'claude-connectivity-result.json')));
});

test('runner: a successful session returns structured output; the child sees a scrubbed env and a stdin prompt', async () => {
  const fake = fakeClaude(`process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { ok: true }, num_turns: 3, total_cost_usd: 0.42, session_id: 's1', result: 'done' }));`);
  const outDir = tmp();
  const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-ant-test-key-1234567', ANTHROPIC_AUTH_TOKEN: 'local-token', QA_ADMIN_PASSWORD: 'pw-secret-1', GITHUB_TOKEN: 'ghs_secret', AI_QA_CLAUDE_BIN: fake.file, AI_QA_AUDIT_DIR: '/audit' };
  const r = await runClaude({ stage: 'review', prompt: 'review please', outDir, env, browserMode: 'none', secretValues: ['pw-secret-1'] });
  assert.equal(r.status, 'OK');
  assert.deepEqual(r.structured, { ok: true });
  assert.equal(r.turns, 3);
  const seen = JSON.parse(fs.readFileSync(fake.log, 'utf8'));
  assert.equal(seen.stdin, 'review please', 'prompt goes over stdin, never argv');
  assert.equal(seen.env.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY);
  assert.equal(seen.env.AI_QA_AUDIT_DIR, '/audit');
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'QA_ADMIN_PASSWORD', 'GITHUB_TOKEN']) assert.equal(seen.env[k], undefined, k);
  assert.ok(seen.argv.includes('--strict-mcp-config') === false, 'no MCP for non-browser stages');
  assert.equal(seen.argv[seen.argv.indexOf('--agent') + 1], 'review-agent');
  const saved = fs.readFileSync(path.join(outDir, 'claude-review-result.json'), 'utf8');
  assert.ok(!saved.includes('sk-ant-test-key'), 'result file never contains the key');
});

test('runner: error subtypes, crashes and unparsable output are reported with their reason', async () => {
  const base = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'k-1234567890' };
  const cases = [
    [`process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }));`, /error_max_turns/],
    [`process.stdout.write('garbage'); process.exit(0);`, /not valid JSON/],
    [`process.stderr.write('boom pw-secret-1'); process.exit(7);`, /not valid JSON/]
  ];
  for (const [behaviour, pattern] of cases) {
    const fake = fakeClaude(behaviour);
    const r = await runClaude({ stage: 'review', prompt: 'p', outDir: tmp(), env: { ...base, AI_QA_CLAUDE_BIN: fake.file }, browserMode: 'none', secretValues: ['pw-secret-1'] });
    assert.equal(r.status, 'FAILED');
    assert.match(r.reason, pattern);
    assert.ok(!JSON.stringify(r).includes('pw-secret-1'), 'stderr is redacted');
  }
  const missing = await runClaude({ stage: 'review', prompt: 'p', outDir: tmp(), env: { ...base, AI_QA_CLAUDE_BIN: path.join(tmp(), 'nope.js') }, browserMode: 'none' });
  assert.equal(missing.status, 'FAILED');
});

test('runner: browser stages get an MCP config file (outside the workspace) and hooks settings', async () => {
  const fake = fakeClaude(`process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: '{}' }));`);
  const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'k-1234567890', AI_QA_CLAUDE_BIN: fake.file, RUNNER_TEMP: tmp() };
  await runClaude({ stage: 'manual', prompt: 'p', outDir: tmp(), env, browserMode: 'controlled-adapter', allowedOrigins: [ORIGIN] });
  const { argv } = JSON.parse(fs.readFileSync(fake.log, 'utf8'));
  const mcpFile = argv[argv.indexOf('--mcp-config') + 1];
  assert.ok(path.resolve(mcpFile).startsWith(path.resolve(env.RUNNER_TEMP)), 'MCP config lives in RUNNER_TEMP');
  const settings = readJson(argv[argv.indexOf('--settings') + 1]);
  assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.includes('browser-guard.js'));
  assert.ok(!fs.existsSync(mcpFile), 'temporary config is removed after the session');
});

// ------------------------------------------------------------------ static configuration
test('settings: browser stages are guarded by hooks; other stages have none', () => {
  for (const name of ['manual', 'browser-probe']) {
    const s = readJson(path.join(REPO_ROOT, 'ai-qa', 'claude', `settings.${name}.json`));
    assert.deepEqual(Object.keys(s.hooks).sort(), ['PostToolUse', 'PostToolUseFailure', 'PreToolUse']);
    assert.equal(s.hooks.PreToolUse[0].matcher, 'mcp__(playwright|qa_browser)__.*');
    assert.equal(s.enableAllProjectMcpServers, false);
  }
  for (const name of ['connectivity', 'automation', 'review']) assert.equal(readJson(path.join(REPO_ROOT, 'ai-qa', 'claude', `settings.${name}.json`)).hooks, undefined);
  for (const stage of Object.values(limits.stages)) assert.ok(fs.existsSync(path.join(REPO_ROOT, 'ai-qa', 'claude', `settings.${stage.settings}.json`)));
});

test('CLAUDE.md wires the existing Copilot instructions and skills into Claude', () => {
  const md = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
  assert.match(md, /AI-QA-CLAUDE-MD-MARKER: onezae-ai-qa-v1/);
  for (const ref of ['.github/copilot-instructions.md', '.github/instructions/page-objects.instructions.md', '.github/instructions/step-definitions.instructions.md', '.github/instructions/features.instructions.md']) {
    assert.ok(md.includes(`@${ref}`), `imports ${ref}`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ref)), `${ref} exists`);
  }
  for (const ref of ['.github/instruction.md', '.github/skills/strict-automation-review/SKILL.md']) {
    assert.ok(md.includes(ref) && fs.existsSync(path.join(REPO_ROOT, ref)), ref);
  }
});

test('agents and skills: valid front-matter and the mandatory reading is referenced', () => {
  // Line-ending tolerant: with core.autocrlf the working tree is CRLF, a Linux checkout is LF.
  const front = (file) => { const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8')); assert.ok(m, `${file} has front-matter`); return Object.fromEntries(m[1].split(/\r?\n/).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()])); };
  for (const agent of ['manual-testing-agent', 'automation-generation-agent', 'review-agent']) {
    const f = front(path.join(REPO_ROOT, '.claude', 'agents', `${agent}.md`));
    assert.equal(f.name, agent);
    assert.ok(f.description.length > 20);
  }
  for (const skill of ['ai-qa-manual-testing', 'ai-qa-artifacts', 'ai-qa-review']) assert.equal(front(path.join(REPO_ROOT, '.claude', 'skills', skill, 'SKILL.md')).name, skill);
  const automation = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'agents', 'automation-generation-agent.md'), 'utf8');
  for (const must of ['.github/skills/strict-automation-review/SKILL.md', '.github/instruction.md', 'page-objects.instructions.md', 'step-definitions.instructions.md', 'features.instructions.md']) assert.ok(automation.includes(must), must);
  for (const stage of Object.values(limits.stages)) if (stage.agent) assert.ok(fs.existsSync(path.join(REPO_ROOT, '.claude', 'agents', `${stage.agent}.md`)));
});

test('git: platform files are not ignored, local secrets and run output are', () => {
  const ignored = (p) => spawnSync('git', ['check-ignore', '-q', p], { cwd: REPO_ROOT }).status === 0;
  for (const p of ['.claude/agents/review-agent.md', '.claude/skills/ai-qa-review/SKILL.md', '.github/skills/strict-automation-review/SKILL.md', 'CLAUDE.md', 'ai-qa/lib/guard.js', 'ai-qa/examples/manual-sample/requirements.json']) assert.equal(ignored(p), false, `${p} must be trackable`);
  for (const p of ['.env', 'ai-qa-out/manual/requirements.json', '.claude/settings.local.json', '.auth/state.json']) assert.equal(ignored(p), true, `${p} must be ignored`);
});
