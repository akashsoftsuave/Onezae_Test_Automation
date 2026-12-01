'use strict';

/**
 * Stand-in for an orchestrator (run-scoped-tests.js / review-correct-loop.js / run-stage.js) used ONLY by the credential-isolation
 * tests. It is started by the REAL workflow launcher (`exec env -u ... node <script> --secrets-stdin <<EOF`) and records, for the test:
 *   1. which QA variables it was STARTED with (its /proc/<pid>/environ equivalent: they must be none);
 *   2. which names it received over stdin, and whether the values are usable by trusted code afterwards;
 *   3. what a Claude session started through the real runner can see (via the probe binary);
 *   4. what the trusted Cucumber child would receive.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = process.env.AI_QA_TEST_REPO_ROOT;
const { receiveSecrets } = require(path.join(root, 'ai-qa', 'lib', 'secret-handover'));
const { runClaude } = require(path.join(root, 'ai-qa', 'lib', 'claude-runner'));
const { buildTestEnv } = require(path.join(root, 'ai-qa', 'lib', 'scoped-run'));

(async () => {
  const startedWith = Object.keys(process.env).filter((k) => /^QA_(ADMIN|RIDER|DRIVER|SYNTHETIC)/.test(k)).sort();
  const received = receiveSecrets();
  // Regression of the job 8 abort (`uv__close: Assertion 'fd > STDERR_FILENO' failed`, exit 134): the hand-over must leave stdin OPEN, otherwise the next
  // pipe libuv creates takes descriptor 0 and closing it aborts the process. Check the descriptor, then spawn children the way the failing step did.
  let stdinStillOpen = true;
  try { fs.fstatSync(0); } catch { stdinStillOpen = false; }
  const piped = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' }); // the shape of runCucumber(): spawnSync with piped stdio
  const afterHandover = { QA_ADMIN_EMAIL: process.env.QA_ADMIN_EMAIL, QA_ADMIN_PASSWORD: process.env.QA_ADMIN_PASSWORD };
  const claude = await runClaude({ stage: 'correction', prompt: 'p', outDir: path.join(process.env.AI_QA_TEST_OUT_DIR, 'claude'), browserMode: 'none', repoRoot: root });
  const cucumberEnv = buildTestEnv(process.env);
  const cucumberChild = JSON.parse(execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { env: cucumberEnv, encoding: 'utf8' }));
  fs.writeFileSync(process.env.AI_QA_TEST_RESULT, JSON.stringify({ startedWith, received: received.sort(), afterHandover, claudeStatus: claude.status, stdinStillOpen, spawnSyncOk: piped.status === 0 && piped.stdout === 'ok', cucumberChild: { QA_ADMIN_EMAIL: cucumberChild.QA_ADMIN_EMAIL, QA_ADMIN_PASSWORD: cucumberChild.QA_ADMIN_PASSWORD, ANTHROPIC_API_KEY: cucumberChild.ANTHROPIC_API_KEY } }));
})().catch((error) => { console.error(error.message); process.exit(1); });
