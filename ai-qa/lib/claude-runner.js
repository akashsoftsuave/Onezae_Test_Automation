'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { REPO_ROOT, readJson, writeJson, ensureDir } = require('./util');
const { redactText } = require('./sanitize');
const { buildMcpConfig } = require('./mcp-config');

/**
 * Non-interactive Claude Code runner (`claude -p`).
 *
 * Chosen over anthropics/claude-code-action because it gives direct, reviewable control over
 * everything the safety model depends on: --strict-mcp-config (only our MCP servers),
 * --permission-mode dontAsk (nothing outside the allow-list can run), --json-schema
 * (structured final answer), --max-turns / --max-budget-usd (budgets), --settings (hooks) and an
 * explicit child environment. Each agent is a separate process with its own session.
 */

const BASE_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'CI', 'RUNNER_TEMP', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS'
];

/** Supported authentication options. ANTHROPIC_API_KEY is the default. */
function resolveAuth(env = process.env) {
  const method = (env.AI_QA_AUTH_METHOD || 'api_key').trim();
  switch (method) {
    case 'api_key':
      return env.ANTHROPIC_API_KEY
        ? { method, configured: true, forward: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } }
        : { method, configured: false, reason: 'ANTHROPIC_API_KEY is not set' };
    case 'oauth_token':
      return env.CLAUDE_CODE_OAUTH_TOKEN
        ? { method, configured: true, forward: { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } }
        : { method, configured: false, reason: 'CLAUDE_CODE_OAUTH_TOKEN is not set' };
    case 'gateway_token':
      // ANTHROPIC_AUTH_TOKEN is only ever used when the repository owner explicitly selects this method.
      return env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_BASE_URL
        ? { method, configured: true, forward: { ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL } }
        : { method, configured: false, reason: 'ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are both required for gateway_token' };
    default:
      return { method, configured: false, reason: `Unsupported AI_QA_AUTH_METHOD "${method}" (supported: api_key, oauth_token, gateway_token)` };
  }
}

const SECRET_LIKE_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|COOKIE|AUTH)/i;

/** The Claude child never receives QA credentials, the GitHub token or any unrelated secret. */
function buildChildEnv(env, auth, extra = {}) {
  const out = {};
  for (const key of BASE_ENV_KEYS) if (env[key] !== undefined) out[key] = env[key];
  // Configuration only. A name that looks like a credential is never forwarded, whatever its prefix (defence in depth: the prefix is a
  // convention, not a guarantee that nobody ever names a secret AI_QA_<something>).
  for (const [key, value] of Object.entries(env)) if (key.startsWith('AI_QA_') && key !== 'AI_QA_AUTH_METHOD' && !SECRET_LIKE_NAME.test(key) && value !== undefined) out[key] = value;
  Object.assign(out, auth.forward || {}, extra, {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1'
  });
  return out;
}

const ALWAYS_DENIED = [
  'WebFetch', 'WebSearch', 'Task', 'Agent',
  'Bash(curl:*)', 'Bash(wget:*)', 'Bash(git push:*)', 'Bash(git commit:*)', 'Bash(git checkout:*)', 'Bash(git reset:*)', 'Bash(gh:*)', 'Bash(rm:*)', 'Bash(env:*)', 'Bash(printenv:*)',
  'Read(./.env)', 'Read(./.env.*)', 'Read(**/.auth/**)', 'Read(**/storage-state*)',
  // Raw output of a scoped execution (it runs with the QA credentials): never needed by an agent, sanitised copies live in ai-qa-out/.
  'Read(./reports/**)', 'Read(./screenshots/**)', 'Read(./videos/**)', 'Read(./test-results/**)',
  // Other processes' environments and system files (`//` is the documented absolute-path form). A bare `Read` allow rule pre-approves reads
  // outside the working directory, and read-only commands (cat, ls, git diff) need no allow rule at all, so these denials AND
  // `permissions.blockReadsOutsideWorkingDirectories` (ai-qa/claude/settings.*.json) AND starting credential-holding orchestrators
  // without credentials in their environment (lib/secret-handover.js) are layered: no single one is relied upon.
  'Read(//proc/**)', 'Read(//sys/**)', 'Read(//etc/**)', 'Read(//run/**)',
  'Bash(*--no-index*)', 'Bash(*/proc/*)', 'Bash(*environ*)',
  'Edit(./.github/**)', 'Write(./.github/**)', 'Edit(./.claude/**)', 'Write(./.claude/**)', 'Edit(./CLAUDE.md)', 'Write(./CLAUDE.md)',
  'Edit(./package.json)', 'Write(./package.json)', 'Edit(./package-lock.json)', 'Write(./package-lock.json)',
  'Edit(./ai-qa/**)', 'Write(./ai-qa/**)', 'Edit(./support/**)', 'Write(./support/**)', 'Edit(./cucumber.js)', 'Write(./cucumber.js)'
];

const BROWSER_TOOLS = {
  'playwright-mcp': ['browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_fill_form', 'browser_press_key', 'browser_select_option', 'browser_hover', 'browser_wait_for', 'browser_take_screenshot', 'browser_find', 'browser_console_messages', 'browser_handle_dialog', 'browser_resize'],
  'controlled-adapter': ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_press_key', 'browser_wait_for', 'browser_take_screenshot', 'browser_verify_visible', 'browser_get_state']
};
const PROBE_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_click'];

const VALIDATE_CMD = 'Bash(node ai-qa/scripts/validate-artifacts.js:*)';
// `git diff` is allowed only in EXACT forms. A prefix rule (`git diff:*`) would also allow `git diff --no-index -a <file> <file>`, which
// prints ANY readable file (for example the environment of the parent process, /proc/<pid>/environ, where the QA credentials live in a job
// that runs the scoped execution), and `--output=<path>`, which writes anywhere. status/log only ever read the repository.
const GIT_READ = ['Bash(git diff)', 'Bash(git diff --stat)', 'Bash(git diff --name-only)', 'Bash(git diff HEAD)', 'Bash(git status:*)', 'Bash(git log:*)'];
const AUTOMATION_WRITE = ['features', 'pages', 'step_definitions', 'utils'].flatMap((d) => [`Edit(./${d}/**)`, `Write(./${d}/**)`]);

function stagePolicy(stage, { toolPrefix = '', browserMode, outRoot = 'ai-qa-out' } = {}) {
  const read = ['Read', 'Glob', 'Grep'];
  const out = (name) => [`Write(./${outRoot}/${name}/**)`, `Edit(./${outRoot}/${name}/**)`];
  switch (stage) {
    case 'connectivity':
      return { allow: ['Read', 'Glob'], hooks: false };
    case 'browserProbe':
      return { allow: PROBE_TOOLS.map((t) => `${toolPrefix}${t}`), hooks: true };
    case 'manual':
      return { allow: [...read, ...out('manual'), VALIDATE_CMD, ...(BROWSER_TOOLS[browserMode] || []).map((t) => `${toolPrefix}${t}`)], hooks: true };
    case 'automation':
    case 'correction':
      return { allow: [...read, ...AUTOMATION_WRITE, ...out('automation'), 'Bash(npm run test:dry-run)', VALIDATE_CMD, ...GIT_READ], hooks: false };
    case 'manualCorrection':
      // Text-only repair of the manual artifacts. No browser, no shell except the validator, and the recorded
      // browser evidence (audit log, screenshots) is read-only.
      return { allow: [...read, ...out('manual'), VALIDATE_CMD], hooks: false, deny: ['Edit(./ai-qa-out/manual/audit/**)', 'Write(./ai-qa-out/manual/audit/**)', 'Edit(./ai-qa-out/manual/screenshots/**)', 'Write(./ai-qa-out/manual/screenshots/**)'] };
    case 'review':
      return { allow: [...read, ...out('review'), VALIDATE_CMD, ...GIT_READ], hooks: false };
    default:
      throw new Error(`Unknown stage: ${stage}`);
  }
}

/**
 * Pure function: everything about how `claude` is invoked, with no side effects.
 * @returns {{args: string[], mcpConfig?: object, policy: object, limits: object}}
 */
function buildInvocation({ stage, limits, agent, browserMode, mcp, schema, model, settingsFile, mcpConfigFile }) {
  const stageLimits = limits.stages[stage];
  if (!stageLimits) throw new Error(`No limits configured for stage ${stage}`);
  const policy = stagePolicy(stage, { toolPrefix: mcp?.toolPrefix, browserMode });

  const args = [
    '-p',
    '--output-format', 'json',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--max-turns', String(stageLimits.maxTurns),
    '--max-budget-usd', String(stageLimits.maxBudgetUsd),
    '--setting-sources', 'project',
    '--settings', settingsFile,
    '--no-session-persistence',
    '--allowedTools', policy.allow.join(','),
    '--disallowedTools', [...ALWAYS_DENIED, ...(policy.deny || [])].join(',')
  ];
  const agentName = agent === undefined ? stageLimits.agent : agent;
  if (agentName) args.push('--agent', agentName);
  if (model) args.push('--model', model);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  if (mcpConfigFile) args.push('--strict-mcp-config', '--mcp-config', mcpConfigFile);
  return { args, policy, limits: stageLimits };
}

/** On Windows an npm-installed `claude` is a .cmd shim, which spawn() cannot start without a shell. */
function findWindowsClaudeExe(env) {
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    const exe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (dir && fs.existsSync(exe)) return exe;
  }
  return null;
}

function resolveBinary(env) {
  const bin = env.AI_QA_CLAUDE_BIN || (process.platform === 'win32' && findWindowsClaudeExe(env)) || 'claude';
  return bin.endsWith('.js') ? { command: process.execPath, prefix: [bin] } : { command: bin, prefix: [] };
}

function parseClaudeOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'Claude output was not valid JSON' };
  }
  const result = Array.isArray(parsed) ? [...parsed].reverse().find((m) => m && m.type === 'result') : parsed;
  if (!result) return { ok: false, error: 'Claude output contained no result message' };
  let structured = result.structured_output;
  if (structured === undefined && typeof result.result === 'string') {
    try { structured = JSON.parse(result.result); } catch { /* free-text result */ }
  }
  return {
    ok: result.is_error !== true && (result.subtype === undefined || result.subtype === 'success'),
    subtype: result.subtype,
    isError: result.is_error === true,
    turns: result.num_turns,
    costUsd: result.total_cost_usd,
    durationMs: result.duration_ms,
    sessionId: result.session_id,
    structured,
    resultText: typeof result.result === 'string' ? result.result : ''
  };
}

/**
 * Runs one Claude session. Never throws for operational failures: returns a status object so the
 * workflow can publish a precise blocker report instead of crashing.
 */
async function runClaude({ stage, prompt, outDir, schema, browserMode, allowedOrigins = [], model, agent, env = process.env, repoRoot = REPO_ROOT, secretValues = [], secretsFile, extraEnv = {} }) {
  const limits = readJson(path.join(repoRoot, 'ai-qa', 'config', 'limits.json'));
  const stageLimits = limits.stages[stage];
  if (!stageLimits) throw new Error(`Unknown stage ${stage}`);
  const auth = resolveAuth(env);
  ensureDir(outDir);
  if (!auth.configured) {
    const result = { status: 'PENDING_CONFIGURATION', reason: auth.reason, authMethod: auth.method };
    writeJson(path.join(outDir, `claude-${stage}-result.json`), result);
    return result;
  }

  const runtimeDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || require('node:os').tmpdir(), 'ai-qa-claude-'));
  let mcp;
  let mcpConfigFile;
  if (browserMode && browserMode !== 'none') {
    mcp = buildMcpConfig({
      mode: browserMode, allowedOrigins, outDir: path.resolve(repoRoot, 'ai-qa-out', 'manual'), secretsFile,
      maxActions: Number(env.AI_QA_MAX_BROWSER_ACTIONS || limits.maxBrowserActions),
      channel: env.AI_QA_BROWSER_CHANNEL || (browserMode === 'playwright-mcp' ? 'chrome' : undefined),
      noSandbox: env.AI_QA_BROWSER_NO_SANDBOX === 'true'
    });
    mcpConfigFile = path.join(runtimeDir, 'mcp.json');
    writeJson(mcpConfigFile, mcp.config);
  }

  const settingsFile = path.resolve(repoRoot, 'ai-qa', 'claude', `settings.${stageLimits.settings}.json`);
  const invocation = buildInvocation({ stage, limits, agent, browserMode, mcp, schema, model: model || env.AI_QA_MODEL, settingsFile, mcpConfigFile });
  const childEnv = buildChildEnv(env, auth, {
    AI_QA_MAX_BROWSER_ACTIONS: String(env.AI_QA_MAX_BROWSER_ACTIONS || limits.maxBrowserActions),
    ...extraEnv
  });
  const { command, prefix } = resolveBinary(env);

  const started = Date.now();
  const outcome = await new Promise((resolve) => {
    const child = spawn(command, [...prefix, ...invocation.args], { cwd: repoRoot, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, stageLimits.timeoutMinutes * 60 * 1000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ spawnError: error.message, stdout, stderr, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    child.stdin.end(prompt);
  });

  fs.rmSync(runtimeDir, { recursive: true, force: true });
  const safe = (text) => redactText(String(text || ''), { secretValues, redactPhones: false }).slice(0, 4000);
  let result;
  if (outcome.spawnError) {
    result = { status: 'FAILED', reason: `Unable to start claude: ${safe(outcome.spawnError)}` };
  } else if (outcome.timedOut) {
    result = { status: 'TIMEOUT', reason: `Stage ${stage} exceeded ${stageLimits.timeoutMinutes} minutes` };
  } else {
    const parsed = parseClaudeOutput(outcome.stdout);
    if (!parsed.ok && parsed.error) result = { status: 'FAILED', reason: parsed.error, stdoutExcerpt: safe(outcome.stdout).slice(0, 600), stderr: safe(outcome.stderr), exitCode: outcome.code };
    else {
      const withinLimits = parsed.subtype === undefined || parsed.subtype === 'success';
      result = {
        status: parsed.ok && outcome.code === 0 ? 'OK' : 'FAILED',
        reason: parsed.ok ? undefined : `Claude reported ${parsed.isError && withinLimits ? 'an error' : parsed.subtype || 'an error'}${withinLimits ? '' : ' (budget/turn limit reached)'}${parsed.resultText ? `: ${safe(parsed.resultText).slice(0, 160)}` : ''}`,
        exitCode: outcome.code,
        turns: parsed.turns,
        costUsd: parsed.costUsd,
        sessionId: parsed.sessionId,
        structured: parsed.structured,
        resultText: safe(parsed.resultText),
        stderr: outcome.code === 0 ? undefined : safe(outcome.stderr)
      };
    }
  }
  result.stage = stage;
  result.authMethod = auth.method;
  result.wallClockMs = Date.now() - started;
  result.limits = { maxTurns: stageLimits.maxTurns, maxBudgetUsd: stageLimits.maxBudgetUsd, timeoutMinutes: stageLimits.timeoutMinutes };
  writeJson(path.join(outDir, `claude-${stage}-result.json`), result);
  return result;
}

module.exports = {
  resolveAuth, buildChildEnv, buildInvocation, stagePolicy, parseClaudeOutput, runClaude, resolveBinary,
  ALWAYS_DENIED, BROWSER_TOOLS, BASE_ENV_KEYS
};
