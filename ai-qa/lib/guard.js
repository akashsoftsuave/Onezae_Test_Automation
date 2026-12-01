'use strict';

/**
 * Enforcement logic for the browser guard hook (PreToolUse / PostToolUse / PostToolUseFailure).
 *
 * Why a hook in addition to `--allowedTools` and MCP flags:
 *  - Playwright MCP's --allowed-origins "does not serve as a security boundary" and ignores redirects.
 *  - Budgets (browser actions) and the audit trail must be enforced outside the model's control.
 *  - The audit trail is the ground truth that validate-artifacts uses to reject fabricated evidence.
 *
 * The guard fails closed: missing configuration denies the call.
 */

const fs = require('node:fs');
const path = require('node:path');

const TOOL_PATTERN = /^mcp__(playwright|qa_browser)__(browser_[a-z_]+)$/;

const ALLOWED_TOOLS = new Set([
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_press_key', 'browser_select_option', 'browser_hover', 'browser_wait_for', 'browser_take_screenshot',
  'browser_tabs', 'browser_resize', 'browser_console_messages', 'browser_handle_dialog', 'browser_close',
  'browser_find', 'browser_verify_visible', 'browser_get_state'
]);
const ALLOWED_KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Space', 'Shift+Tab']);
const SECRET_NAMES = new Set(['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE']);
const MAX_TYPED_LENGTH = 200;
const SCREENSHOT_NAME = /^[A-Za-z0-9._-]{1,80}\.png$/;

function allow(updatedInput) {
  return { decision: 'allow', updatedInput };
}
function deny(reason) {
  return { decision: 'deny', reason };
}

function readConfig(env) {
  const auditDir = env.AI_QA_AUDIT_DIR;
  return {
    auditDir,
    allowedOrigins: String(env.AI_QA_ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean),
    maxActions: Number(env.AI_QA_MAX_BROWSER_ACTIONS || 0),
    screenshotDir: env.AI_QA_SCREENSHOT_DIR || 'ai-qa-out/manual/screenshots',
    loginPath: env.AI_QA_LOGIN_PATH || '/login'
  };
}

function withLock(dir, fn) {
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        // A crashed hook can leave a stale lock; recover rather than stall the run.
        try { fs.rmdirSync(lock); } catch { /* another process won */ }
        continue;
      }
      const wait = Date.now() + 15;
      while (Date.now() < wait) { /* brief spin; hooks are short-lived processes */ }
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmdirSync(lock); } catch { /* already released */ }
  }
}

function auditFile(cfg) { return path.join(cfg.auditDir, 'browser-audit.jsonl'); }
function stateFile(cfg) { return path.join(cfg.auditDir, 'guard-state.json'); }

function readState(cfg) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(cfg), 'utf8'));
  } catch {
    return { credentialsOnScreen: false, authenticatedSeen: false, credentialsEntered: false, lastPath: '' };
  }
}
function writeState(cfg, state) { fs.writeFileSync(stateFile(cfg), JSON.stringify(state), 'utf8'); }

function readEntries(cfg) {
  if (!fs.existsSync(auditFile(cfg))) return [];
  return fs.readFileSync(auditFile(cfg), 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

function append(cfg, entry) {
  fs.appendFileSync(auditFile(cfg), `${JSON.stringify(entry)}\n`, 'utf8');
}

function secretNamesIn(input) {
  const values = [];
  if (typeof input.text === 'string') values.push(input.text);
  if (typeof input.value === 'string') values.push(input.value);
  if (Array.isArray(input.fields)) for (const f of input.fields) if (f && typeof f.value === 'string') values.push(f.value);
  return values.filter((v) => SECRET_NAMES.has(v.trim()));
}

function typedValues(input) {
  const values = [];
  if (typeof input.text === 'string') values.push(input.text);
  if (typeof input.secretName === 'string') values.push(input.secretName);
  if (Array.isArray(input.fields)) for (const f of input.fields) if (f && typeof f.value === 'string') values.push(f.value);
  return values;
}

/** PreToolUse decision. Writes a `call` (or `deny`) audit line; returns the decision object. */
function pre(payload, env = process.env) {
  const match = TOOL_PATTERN.exec(payload.tool_name || '');
  if (!match) return allow(); // not a browser tool: this guard is not responsible
  const [, server, tool] = match;
  const cfg = readConfig(env);
  if (!cfg.auditDir || cfg.allowedOrigins.length === 0 || !(cfg.maxActions > 0)) {
    return deny('AI QA guard is not configured (AI_QA_AUDIT_DIR, AI_QA_ALLOWED_ORIGINS, AI_QA_MAX_BROWSER_ACTIONS)');
  }
  fs.mkdirSync(cfg.auditDir, { recursive: true });
  const input = payload.tool_input || {};

  return withLock(cfg.auditDir, () => {
    const entries = readEntries(cfg);
    const calls = entries.filter((e) => e.event === 'call');
    const seq = (entries.reduce((max, e) => Math.max(max, e.seq || 0), 0)) + 1;
    const refuse = (reason) => {
      append(cfg, { seq, ts: new Date().toISOString(), event: 'deny', server, tool, reason });
      return deny(reason);
    };

    if (!ALLOWED_TOOLS.has(tool)) return refuse(`Tool ${tool} is not permitted for QA exploration`);
    if (calls.length >= cfg.maxActions) return refuse(`Browser action budget exhausted (${cfg.maxActions})`);

    let updatedInput;
    if (tool === 'browser_navigate') {
      let origin;
      try { origin = new URL(input.url).origin; } catch { return refuse('Navigation URL is invalid'); }
      if (!cfg.allowedOrigins.includes(origin)) return refuse(`Navigation to ${origin} is outside the approved QA origin`);
    }
    if (tool === 'browser_press_key' && !ALLOWED_KEYS.has(String(input.key))) return refuse(`Key ${String(input.key).slice(0, 20)} is not permitted`);
    if (tool === 'browser_type' || tool === 'browser_fill_form') {
      for (const value of typedValues(input)) {
        if (value.length > MAX_TYPED_LENGTH) return refuse(`Typed text exceeds ${MAX_TYPED_LENGTH} characters`);
      }
    }
    if (tool === 'browser_take_screenshot') {
      const state = readState(cfg);
      if (state.authenticatedSeen) return refuse('Screenshots are disabled after authentication (they may contain PII); use browser_snapshot');
      if (state.credentialsOnScreen) return refuse('Screenshots are disabled while credentials are on screen; navigate again or use browser_snapshot');
      const requested = input.filename ? path.basename(String(input.filename)) : `shot-${seq}.png`;
      if (!SCREENSHOT_NAME.test(requested)) return refuse('Screenshot filename must match [A-Za-z0-9._-]+.png');
      updatedInput = { ...input, filename: `${cfg.screenshotDir.replace(/\\/g, '/')}/${requested}` };
    }

    append(cfg, {
      seq, ts: new Date().toISOString(), event: 'call', server, tool,
      toolUseId: payload.tool_use_id || null,
      targetOrigin: tool === 'browser_navigate' ? new URL(input.url).origin : undefined
    });

    const names = secretNamesIn(input);
    if (names.length > 0) {
      const state = readState(cfg);
      state.credentialsEntered = true;
      state.credentialsOnScreen = true;
      writeState(cfg, state);
    }
    if (tool === 'browser_navigate') {
      const state = readState(cfg);
      state.credentialsOnScreen = false;
      writeState(cfg, state);
    }
    return { ...allow(updatedInput), seq, budget: { used: calls.length + 1, max: cfg.maxActions } };
  });
}

function extractText(response) {
  try {
    return typeof response === 'string' ? response : JSON.stringify(response);
  } catch {
    return '';
  }
}

/** PostToolUse / PostToolUseFailure bookkeeping. Returns text that is added to the model context. */
function post(payload, env = process.env, { failed = false } = {}) {
  const match = TOOL_PATTERN.exec(payload.tool_name || '');
  if (!match) return null;
  const cfg = readConfig(env);
  if (!cfg.auditDir || !fs.existsSync(auditFile(cfg))) return null;
  const tool = match[2];

  return withLock(cfg.auditDir, () => {
    const entries = readEntries(cfg);
    const calls = entries.filter((e) => e.event === 'call');
    const resolved = new Set(entries.filter((e) => e.event === 'result').map((e) => e.seq));
    const call = [...calls].reverse().find((c) =>
      !resolved.has(c.seq) && (payload.tool_use_id ? c.toolUseId === payload.tool_use_id : c.tool === tool)
    );
    if (!call) return null;

    const text = extractText(payload.tool_response);
    const errorish = failed || /"isError"\s*:\s*true|### Error/.test(text);
    append(cfg, { seq: call.seq, ts: new Date().toISOString(), event: 'result', tool, ok: !errorish, responseBytes: text.length });

    const pageUrl = /Page URL:\s*(\S+?)(?:\\n|\s|"|$)/.exec(text);
    const state = readState(cfg);
    if (pageUrl) {
      try {
        const url = new URL(pageUrl[1]);
        state.lastPath = url.pathname;
        if (state.credentialsEntered && url.pathname !== cfg.loginPath && url.pathname !== '/') state.authenticatedSeen = true;
      } catch { /* ignore unparsable URL */ }
      writeState(cfg, state);
    }
    return `[AI-QA audit] ${tool} recorded as auditSeq ${call.seq} (${errorish ? 'FAILED' : 'ok'}). Cite this number in browser-observations.json. Browser actions used: ${calls.length}/${cfg.maxActions}.`;
  });
}

module.exports = { pre, post, ALLOWED_TOOLS, TOOL_PATTERN, SECRET_NAMES, readEntries, readConfig };
