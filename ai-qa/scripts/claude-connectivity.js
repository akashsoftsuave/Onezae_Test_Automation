#!/usr/bin/env node
'use strict';

/**
 * Claude connectivity verification (non-interactive `claude -p`). Proves, with evidence the model
 * cannot guess:
 *   1. authentication works (a live structured answer comes back, echoing a fresh nonce);
 *   2. the repository is readable (first line of .github/instruction.md);
 *   3. CLAUDE.md is auto-discovered (marker line, reported WITHOUT reading the file);
 *   4. existing project instructions/skills are discoverable (skill name from SKILL.md);
 *   5. structured output conforms to the schema.
 * Missing credentials are reported as PENDING_CONFIGURATION, not as a failure of the platform.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runClaude, resolveAuth } = require('../lib/claude-runner');
const { loadSchema, validate } = require('../lib/schemas');
const { writeJson, parseArgs, REPO_ROOT } = require('../lib/util');
const { appendStepSummary, annotate } = require('../lib/status');

const MARKER_RE = /AI-QA-CLAUDE-MD-MARKER:\s*(\S+)/;

function expectedFacts() {
  const claudeMd = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
  const marker = MARKER_RE.exec(claudeMd);
  const instruction = fs.readFileSync(path.join(REPO_ROOT, '.github', 'instruction.md'), 'utf8').split('\n').find((l) => l.trim().length > 0).trim();
  const skill = /^name:\s*(\S+)/m.exec(fs.readFileSync(path.join(REPO_ROOT, '.github', 'skills', 'strict-automation-review', 'SKILL.md'), 'utf8'));
  return { marker: marker && marker[1], instruction, skill: skill && skill[1] };
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const outFile = path.resolve(REPO_ROOT, args.out || 'ai-qa-out/preflight/claude.json');
  const auth = resolveAuth(process.env);
  const checks = [];
  const blockers = [];
  const add = (name, status, detail) => checks.push({ name, status, detail: String(detail).slice(0, 580) });
  let overall;

  if (!auth.configured) {
    add('Claude authentication', 'PENDING_CONFIGURATION', `${auth.reason} (method: ${auth.method}). Runtime authentication is NOT verified.`);
    overall = 'PENDING_CONFIGURATION';
    blockers.push(`Claude credentials are not configured: ${auth.reason}`);
  } else {
    const expected = expectedFacts();
    const nonce = crypto.randomBytes(8).toString('hex');
    const prompt = [
      'This is a connectivity check. Do not modify anything.',
      `1. Echo this nonce exactly in "nonce": ${nonce}`,
      '2. "claudeMdMarker": the value after "AI-QA-CLAUDE-MD-MARKER:" from the CLAUDE.md instructions already loaded in your context. Do NOT read CLAUDE.md with a tool; if it is not in your context, answer "NOT_LOADED".',
      '3. "instructionFirstLine": use the Read tool on .github/instruction.md and return its first non-empty line, verbatim.',
      '4. "skillName": use the Read tool on .github/skills/strict-automation-review/SKILL.md and return the `name:` value from its frontmatter.',
      '5. "repositoryHasPackageJson": true if package.json exists at the repository root (use Glob).',
      'Reply only with the structured output.'
    ].join('\n');
    const result = await runClaude({ stage: 'connectivity', prompt, outDir: path.resolve(REPO_ROOT, 'ai-qa-out', 'preflight'), schema: loadSchema('connectivity-output'), browserMode: 'none' });

    if (result.status === 'PENDING_CONFIGURATION') {
      add('Claude authentication', 'PENDING_CONFIGURATION', result.reason);
      overall = 'PENDING_CONFIGURATION';
      blockers.push(result.reason);
    } else if (result.status !== 'OK') {
      add('Claude invocation', 'FAIL', `${result.status}: ${result.reason || 'unknown'}${result.stderr ? ` | ${result.stderr.slice(0, 200)}` : ''}`);
      overall = 'FAIL';
      blockers.push(`Claude invocation failed: ${result.status}`);
    } else {
      add('Claude authentication', 'PASS', `live response received (turns: ${result.turns}, cost: $${result.costUsd})`);
      const out = result.structured;
      const schemaVerdict = out ? validate('connectivity-output', out) : { valid: false, errors: ['no structured output'] };
      add('Structured output', schemaVerdict.valid ? 'PASS' : 'FAIL', schemaVerdict.valid ? 'conforms to connectivity-output schema' : schemaVerdict.errors.join('; '));
      if (schemaVerdict.valid) {
        add('Nonce echo', out.nonce === nonce ? 'PASS' : 'FAIL', out.nonce === nonce ? 'nonce matched' : 'nonce mismatch');
        add('Repository access', out.instructionFirstLine === expected.instruction ? 'PASS' : 'FAIL', out.instructionFirstLine === expected.instruction ? 'read .github/instruction.md' : 'first line did not match the repository file');
        add('CLAUDE.md discovery', out.claudeMdMarker === expected.marker ? 'PASS' : 'FAIL', out.claudeMdMarker === expected.marker ? 'marker found in auto-loaded context' : `marker not reported (got "${String(out.claudeMdMarker).slice(0, 40)}")`);
        add('Project instruction/skill discovery', out.skillName === expected.skill ? 'PASS' : 'FAIL', out.skillName === expected.skill ? `skill "${expected.skill}" read` : 'skill name did not match');
      }
      overall = checks.every((c) => c.status === 'PASS') ? 'PASS' : 'FAIL';
      for (const c of checks) if (c.status === 'FAIL') blockers.push(`${c.name}: ${c.detail}`);
    }
  }

  const report = { kind: 'claude', overall, generatedAt: new Date().toISOString(), checks, blockers };
  const verdict = validate('preflight-report', report);
  if (!verdict.valid) throw new Error(`Internal error: claude report invalid: ${verdict.errors.join('; ')}`);
  writeJson(outFile, report);
  for (const c of checks) console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  console.log(`Claude connectivity: ${overall}`);
  // The job stays green on PENDING_CONFIGURATION (a missing secret is not a platform defect), so say it plainly where people look.
  const shown = { PASS: 'PASSED', FAIL: 'FAILED', PENDING_CONFIGURATION: 'PENDING_CONFIGURATION' }[overall] || overall;
  appendStepSummary([
    `### Claude connectivity: ${shown}`,
    overall === 'PASS' ? 'Authentication, repository access, CLAUDE.md discovery and structured output were verified.' : overall === 'PENDING_CONFIGURATION' ? '**Nothing was verified.** Claude credentials are not configured, so no agent stage will run until they are. Set the secret for the selected `AI_QA_AUTH_METHOD` (see docs/ai-qa/README.md).' : 'A verification check failed; agent stages will not run.',
    ...checks.map((c) => `- ${c.status}: ${c.name}`)
  ]);
  if (overall === 'PENDING_CONFIGURATION') annotate('warning', 'Claude connectivity is PENDING_CONFIGURATION: credentials are not configured, nothing was verified and agent stages will not run.');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=${overall === 'PASS'}\nstatus=${overall}\n`);
  process.exitCode = overall === 'FAIL' ? 1 : 0;
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
