'use strict';

const fs = require('node:fs');

/**
 * Credential hand-over without an environment.
 *
 * A process's environment block is readable through /proc/<pid>/environ by every process of the same user. A workflow step that gives
 * an orchestrator the QA credentials as environment variables therefore also gives them to every Claude session the orchestrator
 * starts (the session is its child, and its Read/`cat`/`git diff --no-index` can open that file). So the workflow starts the orchestrator
 * WITHOUT those variables (`exec env -u ...`) and hands the values over a pipe on stdin instead; this module receives them.
 *
 * The values are then assigned to the orchestrator's `process.env` at RUNTIME. That is what the trusted code (the scoped execution, the
 * redaction of outgoing artifacts, the secrets file of the browser MCP server) already reads, but a runtime assignment does not
 * change /proc/<pid>/environ, which keeps showing the environment the process was started with. Claude sessions are started with an
 * explicit, scrubbed environment (claude-runner.js), so they never receive these values either.
 *
 * Wire format: one `NAME=<base64 of the value>` line per credential. Only the names below are accepted; anything else is ignored.
 */

const HANDOVER_NAMES = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE', 'QA_SYNTHETIC_CUSTOMER_NAME', 'QA_SYNTHETIC_CUSTOMER_ID'];

function parseHandover(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const name = line.slice(0, index).trim();
    if (!HANDOVER_NAMES.includes(name)) continue;
    const value = Buffer.from(line.slice(index + 1).trim(), 'base64').toString('utf8');
    if (value.length > 0) out[name] = value;
  }
  return out;
}

/**
 * When `--secrets-stdin` is present, reads the hand-over from stdin (leaving stdin OPEN, see the note below) and assigns the values to `env` (runtime only).
 * Returns the NAMES received (never the values). Without the flag nothing is read: scripts keep working with credentials in the
 * environment (local development, tests).
 */
function receiveSecrets({ argv = process.argv.slice(2), env = process.env, read = () => fs.readFileSync(0, 'utf8') } = {}) {
  if (!argv.includes('--secrets-stdin')) return [];
  let text = '';
  try { text = read(); } catch { text = ''; }
  const secrets = parseHandover(text);
  Object.assign(env, secrets);
  // NEVER close fd 0 (or 1, 2). Closing stdin frees descriptor 0, the next pipe libuv creates (the stdio pipes of ANY child process spawned
  // afterwards) is then assigned descriptor 0, and closing that handle trips libuv's `uv__close: Assertion 'fd > STDERR_FILENO' failed`
  // (SIGABRT, exit 134). That is the job 8 failure. The hand-over pipe is already drained, so nothing readable is left on it; only if stdin was a
  // regular (already unlinked) file is its content wiped, in place.
  try { if (fs.fstatSync(0).isFile()) fs.ftruncateSync(0, 0); } catch { /* a pipe or a closed stdin: nothing to wipe */ }
  return Object.keys(secrets);
}

module.exports = { receiveSecrets, parseHandover, HANDOVER_NAMES };
