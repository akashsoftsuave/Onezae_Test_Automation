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
  [/\bdotenv\b|(?<!process)\.env\b/, 'touches an environment file'],
  [/storageState|\.cookies\s*\(|document\.cookie|localStorage|sessionStorage|\bauthorization\b|\bbearer\b/i, 'reaches session or authorization data'],
  [/process\.(?:binding|dlopen|kill|chdir)\b/, 'low-level process access'],
  [/https?:\/\/(?!(?:[\w.-]*\.)?example\.(?:invalid|test|com|org)\b)/, 'hard-codes an absolute URL']
];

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
  return [...new Set(problems)];
}

module.exports = { scanAddedLines, ALLOWED_ENV, CODE_RULES };
