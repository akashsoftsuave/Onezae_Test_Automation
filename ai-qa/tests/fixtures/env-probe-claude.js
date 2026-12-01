'use strict';

/**
 * A stand-in `claude` executable used ONLY by the credential-isolation tests. It records what a real agent session could see:
 * the environment of the session itself and of a SUBPROCESS it starts (which is what an allowed Bash tool call would be), plus the
 * paths it was started with. Nothing here is sensitive: the tests feed it synthetic secrets to prove they never arrive.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const sub = JSON.parse(execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { encoding: 'utf8' }));
  const stage = argv[argv.indexOf('--agent') + 1] || 'unknown';
  const record = {
    stage,
    argv,
    cwd: process.cwd(),
    self: { ...process.env },
    subprocess: sub,
    allowedTools: argv[argv.indexOf('--allowedTools') + 1] || '',
    promptChars: stdin.length
  };
  const out = path.resolve(process.env.AI_QA_PROBE_OUT || 'env-probe.jsonl');
  fs.appendFileSync(out, `${JSON.stringify(record)}\n`);
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 0.01, session_id: 'probe', structured_output: { status: 'READY', summary: 'probe', outputs: [], openQuestions: [], blockers: [] }, result: 'ok' }));
});
