#!/usr/bin/env node
'use strict';

/**
 * Proves that CLAUDE can call browser tools non-interactively (not just that the MCP server works).
 * A minimal session navigates to the QA login page, snapshots it and reports what it saw. The guard
 * hook's audit log is independent evidence that real browser tool calls happened.
 *
 *   node ai-qa/scripts/claude-browser-probe.js --auto      try the mode selected by browser-connectivity, then the other
 *   node ai-qa/scripts/claude-browser-probe.js --mode <m>  probe one mode
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runClaude, resolveAuth } = require('../lib/claude-runner');
const { assessQaUrl } = require('../lib/origins');
const { loadSchema, validate } = require('../lib/schemas');
const { writeJson, readJson, parseArgs, REPO_ROOT, ensureDir } = require('../lib/util');

async function probeOnce(mode, assessment) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name: `${mode}: ${name}`, status, detail: String(detail).slice(0, 560) });
  const auditDir = path.resolve(REPO_ROOT, 'ai-qa-out', 'preflight', `probe-audit-${mode}`);
  fs.rmSync(auditDir, { recursive: true, force: true });
  ensureDir(auditDir);
  const nonce = crypto.randomBytes(8).toString('hex');
  const loginUrl = new URL('/login', assessment.origin).href;
  const prompt = [
    'This is a browser-tool connectivity probe. Do not test anything else and do not modify files.',
    `1. Navigate the browser to ${loginUrl}.`,
    '2. If a tunnel warning page ("You are about to connect to a developer tunnel" / "Visit Site") appears, click its Continue/Visit Site button once.',
    '3. Take an accessibility snapshot.',
    `4. Reply only with structured output: nonce "${nonce}", whether you navigated, whether the Log In button, the Email/Username* field and the Password* field are visible in the snapshot, and the page title.`
  ].join('\n');
  const result = await runClaude({
    stage: 'browserProbe', prompt, outDir: path.resolve(REPO_ROOT, 'ai-qa-out', 'preflight'), schema: loadSchema('browser-probe-output'),
    browserMode: mode, allowedOrigins: [assessment.origin],
    extraEnv: { AI_QA_AUDIT_DIR: auditDir, AI_QA_ALLOWED_ORIGINS: assessment.origin, AI_QA_SCREENSHOT_DIR: 'ai-qa-out/preflight/screenshots' }
  });
  if (result.status !== 'OK') {
    add('Claude -> browser tool invocation', 'FAIL', `${result.status}: ${result.reason || 'unknown'}`);
    return { ok: false, checks };
  }
  const out = result.structured;
  const verdict = out ? validate('browser-probe-output', out) : { valid: false, errors: ['no structured output'] };
  add('Structured output', verdict.valid ? 'PASS' : 'FAIL', verdict.valid ? 'conforms to schema' : verdict.errors.join('; '));
  const auditFile = path.join(auditDir, 'browser-audit.jsonl');
  const entries = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const calls = entries.filter((e) => e.event === 'call');
  const navigated = calls.some((c) => c.tool === 'browser_navigate');
  const snapshotted = calls.some((c) => c.tool === 'browser_snapshot');
  add('Browser tools actually invoked', navigated && snapshotted ? 'PASS' : 'FAIL', `independent audit log shows ${calls.length} call(s); navigate=${navigated}, snapshot=${snapshotted}`);
  if (verdict.valid) {
    add('Nonce echo', out.nonce === nonce ? 'PASS' : 'FAIL', out.nonce === nonce ? 'nonce matched' : 'nonce mismatch');
    const sawLogin = out.loginButtonVisible && out.emailFieldVisible && out.passwordFieldVisible;
    add('Login page observed by Claude', sawLogin ? 'PASS' : 'FAIL', sawLogin ? 'Claude reports the login controls are visible' : 'Claude did not observe the login controls');
  }
  return { ok: checks.every((c) => c.status === 'PASS'), checks };
}

(async () => {
  const args = parseArgs(process.argv.slice(2), { booleans: ['auto'] });
  const outFile = path.resolve(REPO_ROOT, args.out || 'ai-qa-out/preflight/claude-browser.json');
  const checks = [];
  let overall = 'FAIL';
  let finalMode = 'none';

  const auth = resolveAuth(process.env);
  const assessment = assessQaUrl(process.env.QA_BASE_URL);
  let candidates = args.mode ? [args.mode] : [];
  if (args.auto) {
    const browserReport = path.resolve(REPO_ROOT, 'ai-qa-out', 'preflight', 'browser.json');
    const report = fs.existsSync(browserReport) ? readJson(browserReport) : { checks: [], browserMode: 'none' };
    const passed = (mode) => report.checks.some((c) => c.name === `${mode}: login page identity` && c.status === 'PASS');
    candidates = ['playwright-mcp', 'controlled-adapter'].filter(passed);
    if (report.browserMode === 'controlled-adapter') candidates = candidates.filter((m) => m === 'controlled-adapter');
  }
  candidates = candidates.filter((m) => ['playwright-mcp', 'controlled-adapter'].includes(m));

  if (candidates.length === 0) {
    checks.push({ name: 'Browser mode', status: 'FAIL', detail: 'no usable browser mode was available to probe' });
  } else if (!assessment.ok) {
    checks.push({ name: 'QA URL policy', status: 'FAIL', detail: assessment.reasons.join('; ') });
  } else if (!auth.configured) {
    checks.push({ name: 'Claude -> browser tool invocation', status: 'PENDING_CONFIGURATION', detail: `${auth.reason}. Runtime verification pending.` });
    overall = 'PENDING_CONFIGURATION';
    finalMode = candidates[0];
  } else {
    for (const mode of candidates) {
      const probe = await probeOnce(mode, assessment);
      checks.push(...probe.checks);
      if (probe.ok) { overall = 'PASS'; finalMode = mode; break; }
    }
  }
  const blockers = checks.filter((c) => c.status === 'FAIL').map((c) => `${c.name}: ${c.detail}`);
  const report = { kind: 'browser', overall, generatedAt: new Date().toISOString(), browserMode: finalMode, checks, blockers };
  const verdict = validate('preflight-report', report);
  if (!verdict.valid) throw new Error(`Internal error: probe report invalid: ${verdict.errors.join('; ')}`);
  writeJson(outFile, report);
  for (const c of checks) console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  console.log(`Claude browser probe: ${overall} (mode: ${finalMode})`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=${overall === 'PASS'}\nstatus=${overall}\nmode=${finalMode}\n`);
  process.exitCode = overall === 'FAIL' ? 1 : 0;
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
