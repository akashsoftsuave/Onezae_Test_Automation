'use strict';

const { findSensitive } = require('./sanitize');

/**
 * Content gate for ADDED lines of a patch. Generated automation later runs in a job that holds QA
 * credentials, so a manipulated agent must not be able to smuggle in code that reads the wider
 * environment, touches the filesystem/network/processes, or reaches browser session secrets.
 * Existing, human-reviewed code is not scanned (only lines the agent adds). The rules are deliberately
 * blunt; a legitimate need is a human-reviewed exception, never an automatic one.
 */

const ALLOWED_ENV = /^(BASE_URL|QA_ADMIN_EMAIL|QA_ADMIN_PASSWORD|QA_ADMIN_USERNAME|ADMIN_LANDING_PATH|LOGIN_NAVIGATION_TIMEOUT_MS|LOGIN_AUTH_FEEDBACK_TIMEOUT_MS|ONEZAE_ADMIN_URL|BROWSER|HEADLESS|SLOW_MO|SCREENSHOT_PATH|VIDEO_PATH)$/;

const BLOCKED_MODULES = 'child_process|http2?|https|net|tls|dgram|dns|worker_threads|vm|cluster|inspector|repl|fs|fs/promises|os';

const CODE_RULES = [
  [new RegExp(`(?:require\\s*\\(|\\bfrom\\b|\\bimport\\b)\\s*\\(?\\s*['"](?:node:)?(?:${BLOCKED_MODULES})['"]`), 'imports a process/network/filesystem module'],
  [/\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket|EventSource)\b/, 'uses a network primitive'],
  [/\b(?:eval|execSync|spawnSync|execFile|spawn)\s*\(|\bnew\s+Function\b|\bFunction\s*\(/, 'dynamic code or process execution'],
  [/process\.env(?!\.[A-Za-z_][A-Za-z0-9_]*)/, 'reads the environment wholesale (process.env or process.env[...])'],
  // Approved synthetic test data is reachable ONLY through the trusted interface (support/syntheticData.js). Naming a
  // synthetic-data variable in generated code is never needed, so it is rejected even when the read itself looks harmless.
  [/\bQA_SYNTHETIC_/, 'names a synthetic test-data variable directly (use the approved interface support/syntheticData.js)'],
  [/\bdotenv\b|(?<!process)\.env\b/, 'touches an environment file'],
  [/storageState|\.cookies\s*\(|document\.cookie|localStorage|sessionStorage|\bauthorization\b|\bbearer\b/i, 'reaches session or authorization data'],
  [/process\.(?:binding|dlopen|kill|chdir)\b/, 'low-level process access'],
  [/https?:\/\/(?!(?:[\w.-]*\.)?example\.(?:invalid|test|com|org)\b)/, 'hard-codes an absolute URL']
];

/**
 * State-changing operations in generated page objects / utilities, recognised by method name (camelCase verb prefix, so
 * `openEditForm`, `verifyDeleteButtonVisible` and `deletedRowCount` are NOT state-changing, but `deleteCustomer` and
 * `addCustomer` are). Non-mutating UI actions should therefore be named apply/select/open/set/toggle, not add/edit/update/remove.
 */
const STATE_CHANGING = Object.freeze({
  create: /^(?:create|add)(?![a-z])/,
  update: /^(?:update|edit|modify|rename)(?![a-z])/,
  delete: /^(?:delete|remove|destroy|deactivate|suspend|archive|disable|confirm(?:Delete|Deletion|Remove|Removal))(?![a-z])/
});
// The owned-record guard each operation must call (support/testRecords.js).
const REQUIRED_GUARD = Object.freeze({
  create: /\btestRecords\.beforeCreate\b/,
  update: /\btestRecords\.(?:beforeUpdate|requireOwned)\b/,
  delete: /\btestRecords\.beforeDelete\b/
});
const METHOD_DECLARATION = [
  // class method / function declaration:  async deleteCustomer(name) {
  /^\s*(?:static\s+)?(?:async\s+)?(?:function\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{?\s*$/,
  // arrow / function property:  deleteCustomer = async (name) => {
  /^\s*(?:this\.)?([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/
];

/** Added lines per file: { file -> string[] }. */
function addedLinesByFile(body) {
  const files = {};
  let file = null;
  for (const line of String(body).split(/\r?\n/)) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) { file = header[1]; continue; }
    if (file && line.startsWith('+') && !line.startsWith('+++')) (files[file] = files[file] || []).push(line.slice(1));
  }
  return files;
}

/** [{ file, name, operation }] for state-changing methods ADDED to pages/ or utils/ JavaScript files. */
function stateChangingMethods(body) {
  const found = [];
  for (const [file, lines] of Object.entries(addedLinesByFile(body))) {
    if (!/^(?:pages|utils)\/.+\.(?:c|m)?js$/.test(file)) continue;
    for (const line of lines) {
      const name = METHOD_DECLARATION.map((re) => re.exec(line)).find(Boolean)?.[1];
      const operation = name && Object.keys(STATE_CHANGING).find((op) => STATE_CHANGING[op].test(name));
      if (operation) found.push({ file, name, operation });
    }
  }
  return found;
}

function scanAddedLines(body) {
  const problems = [];
  let file = null;
  for (const line of body.split(/\r?\n/)) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      file = header[1];
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++') || !file) continue;
    const text = line.slice(1);
    if (/\.(?:c|m)?js$/.test(file)) {
      for (const [re, why] of CODE_RULES) if (re.test(text)) problems.push(`${file}: added code ${why}`);
      for (const m of text.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
        if (!ALLOWED_ENV.test(m[1])) problems.push(`${file}: added code reads non-approved environment variable ${m[1]}`);
      }
    }
    if (findSensitive(text, { checkEmails: false, checkPhones: false }).length > 0) problems.push(`${file}: added line contains secret/token-like content`);
  }
  // A generated state-changing method must call the owned-record guard (support/testRecords.js): it only ever acts on records
  // this scenario created, within the operations the issue authorised, and registers them for verified cleanup.
  const addedByFile = addedLinesByFile(body);
  for (const { file: methodFile, name, operation } of stateChangingMethods(body)) {
    if (!addedByFile[methodFile].some((l) => REQUIRED_GUARD[operation].test(l))) {
      problems.push(`${methodFile}: added ${operation} method ${name}() without the owned-record guard (call ${operation === 'create' ? 'testRecords.beforeCreate()' : operation === 'update' ? 'testRecords.beforeUpdate(module, name)' : 'testRecords.beforeDelete(module, name)'} from support/testRecords.js)`);
    }
  }
  return [...new Set(problems)];
}

module.exports = { scanAddedLines, stateChangingMethods, addedLinesByFile, ALLOWED_ENV, CODE_RULES, STATE_CHANGING };
