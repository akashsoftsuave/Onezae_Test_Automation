#!/usr/bin/env node
'use strict';

/**
 * Browser connectivity: exercises BOTH browser modes through the real MCP protocol against the
 * QA login page and selects the mode the manual-testing agent will use
 * (primary: playwright-mcp, fallback: controlled-adapter).
 */

const fs = require('node:fs');
const path = require('node:path');
const { probeBrowserMode } = require('../lib/browser-probe');
const { assessQaUrl } = require('../lib/origins');
const { validate } = require('../lib/schemas');
const { writeJson, parseArgs, REPO_ROOT } = require('../lib/util');

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const outFile = path.resolve(REPO_ROOT, args.out || 'ai-qa-out/preflight/browser.json');
  const assessment = assessQaUrl(process.env.QA_BASE_URL);
  const checks = [];
  const blockers = [];
  let selected = 'none';

  if (!assessment.ok) {
    checks.push({ name: 'QA URL policy', status: 'FAIL', detail: assessment.reasons.join('; ') });
    blockers.push(`QA URL policy: ${assessment.reasons.join('; ')}`);
  } else {
    const loginUrl = new URL('/login', assessment.origin).href;
    const channel = process.env.AI_QA_BROWSER_CHANNEL || undefined;
    const results = {};
    for (const mode of ['playwright-mcp', 'controlled-adapter']) {
      results[mode] = await probeBrowserMode({
        mode, loginUrl, outDir: path.resolve(REPO_ROOT, 'ai-qa-out', 'preflight', 'browser-probe'),
        channel: mode === 'playwright-mcp' ? (channel || 'chrome') : channel,
        noSandbox: process.env.AI_QA_BROWSER_NO_SANDBOX === 'true'
      });
      checks.push(...results[mode].checks);
    }
    if (results['playwright-mcp'].ok) selected = 'playwright-mcp';
    else if (results['controlled-adapter'].ok) selected = 'controlled-adapter';
    if (selected === 'none') blockers.push('Neither browser mode could load the QA login page; browser-dependent jobs are blocked.');
    else if (selected === 'controlled-adapter') checks.push({ name: 'Mode selection', status: 'WARN', detail: 'Playwright MCP failed; falling back to the controlled adapter' });
    else checks.push({ name: 'Mode selection', status: 'PASS', detail: 'Playwright MCP selected (primary)' });
  }

  const report = {
    kind: 'browser', overall: selected === 'none' ? 'FAIL' : 'PASS', generatedAt: new Date().toISOString(),
    target: assessment.origin ? `${assessment.origin}/login` : '', browserMode: selected, checks, blockers
  };
  const verdict = validate('preflight-report', report);
  if (!verdict.valid) throw new Error(`Internal error: browser report invalid: ${verdict.errors.join('; ')}`);
  writeJson(outFile, report);
  for (const c of checks) console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  console.log(`Browser connectivity: ${report.overall} (mode: ${selected})`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=${report.overall === 'PASS'}\nmode=${selected}\n`);
  process.exitCode = report.overall === 'FAIL' ? 1 : 0;
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
