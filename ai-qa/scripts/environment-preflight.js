#!/usr/bin/env node
'use strict';

/** Environment preflight CLI. Reads QA_BASE_URL from the environment; writes preflight-report.json. */

const fs = require('node:fs');
const path = require('node:path');
const { runEnvironmentPreflight } = require('../lib/preflight');
const { validate } = require('../lib/schemas');
const { writeJson, parseArgs, REPO_ROOT } = require('../lib/util');

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const outFile = path.resolve(REPO_ROOT, args.out || 'ai-qa-out/preflight/environment.json');
  const result = await runEnvironmentPreflight({ baseUrl: process.env.QA_BASE_URL });
  const report = { kind: 'environment', overall: result.overall, generatedAt: new Date().toISOString(), target: result.target, checks: result.checks, blockers: result.blockers };
  const verdict = validate('preflight-report', report);
  if (!verdict.valid) throw new Error(`Internal error: preflight report invalid: ${verdict.errors.join('; ')}`);
  writeJson(outFile, report);
  for (const c of report.checks) console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  console.log(`Environment preflight: ${report.overall}`);
  if (process.env.GITHUB_OUTPUT) {
    const origin = result.target ? new URL(result.target).origin : '';
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=${report.overall === 'PASS'}\norigin=${origin}\n`);
  }
  process.exitCode = report.overall === 'FAIL' ? 1 : 0;
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
