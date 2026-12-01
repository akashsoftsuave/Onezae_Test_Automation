#!/usr/bin/env node
'use strict';

/**
 * Runs one agent stage as its OWN Claude session and post-processes the output.
 *
 *   node ai-qa/scripts/run-stage.js --stage manual     --browser-mode <playwright-mcp|controlled-adapter>
 *   node ai-qa/scripts/run-stage.js --stage automation
 *   node ai-qa/scripts/run-stage.js --stage review
 *
 * Inputs come from ai-qa-out/ (downloaded artifacts). The Claude child process receives a scrubbed
 * environment: QA credentials reach only the browser MCP server, through a 0600 secrets file that
 * lives outside the workspace and is deleted afterwards.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runClaude } = require('../lib/claude-runner');
const { assessQaUrl } = require('../lib/origins');
const { handoffOutputSchema, validate } = require('../lib/schemas');
const { loadRunContext, configuredSecretValues, configuredSecrets } = require('../lib/run-context');
const { appendStepSummary, annotate } = require('../lib/status');
const { writeSecretsFile } = require('../lib/mcp-config');
const { redactText } = require('../lib/sanitize');
const { runGateWithCorrections } = require('../lib/artifact-gate');
const { collectPatch, verifyPatch } = require('../lib/patch-tools');
const { stampMeta } = require('../lib/stamp');
const { parseArgs, readJson, writeJson, ensureDir, listFiles, REPO_ROOT } = require('../lib/util');

const PROMPT_DIR = path.join(REPO_ROOT, 'ai-qa', 'prompts');

function loadPrompt(name) {
  return fs.readFileSync(path.join(PROMPT_DIR, `${name}.md`), 'utf8');
}

/** The pipeline, not the model, writes agent-handoff.json from the validated structured answer. */
function writeHandoff({ result, dir, runContext, fromAgent, toAgent, defaults }) {
  const structured = result.structured && typeof result.structured === 'object' ? result.structured : null;
  const handoff = {
    meta: runContext.meta,
    fromAgent,
    toAgent,
    status: structured?.status || 'BLOCKED',
    summary: structured?.summary || result.reason || 'The agent did not return a structured summary.',
    outputs: structured?.outputs?.length ? structured.outputs : defaults.outputs,
    openQuestions: structured?.openQuestions || [],
    blockers: structured?.blockers || (result.status === 'OK' ? [] : [result.reason || result.status]),
    ...(structured?.nextStepInstructions ? { nextStepInstructions: structured.nextStepInstructions } : {})
  };
  if (result.status !== 'OK' && handoff.status !== 'BLOCKED') handoff.status = 'BLOCKED';
  const verdict = validate('agent-handoff', handoff);
  if (!verdict.valid) {
    // Never persist an invalid handoff; degrade to a minimal, valid BLOCKED one.
    handoff.status = 'BLOCKED';
    handoff.summary = 'The agent handoff failed schema validation.';
    handoff.outputs = defaults.outputs;
    handoff.openQuestions = [];
    handoff.blockers = verdict.errors.slice(0, 5);
    delete handoff.nextStepInstructions;
  }
  writeJson(path.join(dir, 'agent-handoff.json'), handoff);
  return handoff;
}

function finalizeManual(dir, secretValues) {
  fs.rmSync(path.join(dir, 'mcp-output'), { recursive: true, force: true });
  for (const name of ['guard-state.json']) fs.rmSync(path.join(dir, 'audit', name), { force: true });
  fs.rmSync(path.join(dir, 'audit', '.lock'), { recursive: true, force: true });
  // Defence in depth: redact text evidence in place before anything is uploaded.
  let redacted = 0;
  for (const file of listFiles(path.join(dir, 'snapshots'))) {
    const before = fs.readFileSync(file, 'utf8');
    const after = redactText(before, { secretValues });
    if (after !== before) { fs.writeFileSync(file, after, 'utf8'); redacted += 1; }
  }
  return redacted;
}

/**
 * Local quality gate + bounded corrections for the manual stage. Returns the (possibly downgraded) stage result and handoff.
 * A stage that never ran (PENDING_CONFIGURATION) has nothing to validate, so it is not reported as INVALID.
 */
async function gateManualStage({ dir, runContext, outRoot, result, handoff, secretValues }) {
  if (result.status === 'PENDING_CONFIGURATION') return { result, handoff };
  // Deterministic local quality gate BEFORE upload: the same validator as the CI hard gate, scanned with the REAL
  // secret values (the agent never has them), plus at most N bounded, audited correction sessions for "form"
  // errors. It never relaxes a check and never edits browser evidence.
  const limits = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'));
  const maxAttempts = limits.maxArtifactCorrectionAttempts ?? 2;
  const correctionDir = path.join(outRoot, 'manual-correction');
  const gate = await runGateWithCorrections({
    dir, runContext, secrets: configuredSecrets(), maxAttempts, correct: result.status === 'OK', requestDir: correctionDir,
    afterCorrection: () => { stampMeta(dir, runContext.meta); finalizeManual(dir, secretValues); },
    runCorrection: ({ attempt, requestFile }) => runClaude({
      stage: 'manualCorrection', outDir: correctionDir, schema: handoffOutputSchema(), browserMode: 'none', secretValues,
      prompt: loadPrompt('manual-correction')
        .replace('{{ATTEMPT}}', String(attempt)).replace('{{MAX_ATTEMPTS}}', String(maxAttempts))
        .replace('{{REQUEST_FILE}}', () => path.relative(REPO_ROOT, requestFile).split(path.sep).join('/'))
    })
  });
  writeJson(path.join(dir, 'artifact-gate.json'), gate.report);
  if (gate.status === 'INVALID') {
    if (result.status === 'OK') result = { ...result, status: 'INVALID', reason: `The manual artifacts failed the local quality gate (${gate.report.final.errors} error(s); ${gate.report.stopReason || 'see artifact-gate.json'}).` };
    handoff = writeHandoff({ result, dir, runContext, fromAgent: 'manual-testing-agent', toAgent: 'automation-generation-agent', defaults: { outputs: ['requirements.json'] } });
  }
  const describe = (e) => `${e.category}${e.detection ? `/${e.detection}` : ''}${e.file ? ` ${e.file}` : ''}${e.path ? ` at ${e.path}` : ''}`;
  console.log(`artifact gate: ${gate.status}; correction attempts ${gate.report.attemptsUsed}/${maxAttempts}${gate.report.attempts.some((a) => a.outcome === 'FIXED') ? ' (artifacts corrected)' : ''}`);
  for (const e of gate.report.errors.slice(0, 15)) console.log(`  - ${describe(e)}${e.detail ? `: ${e.detail}` : ''}`);
  appendStepSummary([
    `### Manual artifact gate: ${gate.status}`,
    `Corrections used: ${gate.report.attemptsUsed}/${maxAttempts}${gate.report.stopReason ? ` · ${gate.report.stopReason}` : ''}`,
    ...gate.report.errors.slice(0, 15).map((e) => `- \`${describe(e)}\``)
  ]);
  if (gate.status === 'INVALID') annotate('error', `Manual artifacts are INVALID (${gate.report.final.errors} error(s)); downstream agents are blocked.`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `gate=${gate.status}\n`);
  return { result, handoff };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stage = args.stage;
  if (!['manual', 'automation', 'review'].includes(stage)) throw new Error('--stage must be manual, automation or review');
  const runContext = loadRunContext();
  const outRoot = path.join(REPO_ROOT, 'ai-qa-out');
  const dir = path.join(outRoot, stage);
  ensureDir(dir);
  const secretValues = configuredSecretValues();
  const started = new Date().toISOString();

  let result;
  let secretsFile = null;
  try {
    if (stage === 'manual') {
      const mode = args['browser-mode'];
      if (!['playwright-mcp', 'controlled-adapter'].includes(mode)) throw new Error('--browser-mode is required for the manual stage');
      const assessment = assessQaUrl(process.env.QA_BASE_URL);
      if (!assessment.ok) throw new Error(`QA URL policy: ${assessment.reasons.join('; ')}`);
      fs.rmSync(path.join(dir, 'audit'), { recursive: true, force: true });
      ensureDir(path.join(dir, 'audit'));
      ensureDir(path.join(dir, 'screenshots'));
      ensureDir(path.join(dir, 'snapshots'));
      secretsFile = writeSecretsFile(
        path.join(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'ai-qa-secrets-')), 'qa.env'),
        { QA_ADMIN_EMAIL: process.env.QA_ADMIN_EMAIL, QA_ADMIN_PASSWORD: process.env.QA_ADMIN_PASSWORD, QA_RIDER_PHONE: process.env.QA_RIDER_PHONE, QA_DRIVER_PHONE: process.env.QA_DRIVER_PHONE }
      );
      result = await runClaude({
        stage, prompt: loadPrompt('manual').replace('{{BROWSER_MODE}}', mode).replace('{{LOGIN_URL}}', new URL('/login', assessment.origin).href), outDir: dir,
        schema: handoffOutputSchema(), browserMode: mode, allowedOrigins: [assessment.origin], secretValues, secretsFile,
        extraEnv: {
          AI_QA_AUDIT_DIR: path.join(dir, 'audit'),
          AI_QA_ALLOWED_ORIGINS: assessment.origin,
          AI_QA_SCREENSHOT_DIR: 'ai-qa-out/manual/screenshots',
          AI_QA_BROWSER_MODE: mode
        }
      });
      stampMeta(dir, runContext.meta);
      const redacted = finalizeManual(dir, secretValues);
      if (redacted) console.log(`Redacted ${redacted} snapshot file(s).`);
      let handoff = writeHandoff({ result, dir, runContext, fromAgent: 'manual-testing-agent', toAgent: 'automation-generation-agent', defaults: { outputs: ['requirements.json'] } });

      ({ result, handoff } = await gateManualStage({ dir, runContext, outRoot, result, handoff, secretValues }));
      console.log(`manual stage: ${result.status}; handoff ${handoff.status}`);
    } else if (stage === 'automation') {
      fs.rmSync(path.join(dir, 'automation.patch'), { force: true });
      result = await runClaude({ stage, prompt: loadPrompt('automation'), outDir: dir, schema: handoffOutputSchema(), browserMode: 'none', secretValues });
      stampMeta(dir, runContext.meta);
      const patchFile = path.join(dir, 'automation.patch');
      let patchInfo = { empty: true, files: [] };
      try {
        patchInfo = collectPatch({ allowedPrefixes: runContext.writablePaths, outFile: patchFile });
        const verdict = verifyPatch({ patchFile, allowedPrefixes: runContext.writablePaths });
        if (verdict.problems.length > 0) throw new Error(`Patch verification failed: ${verdict.problems.join('; ')}`);
      } catch (error) {
        result = { ...result, status: 'FAILED', reason: error.message };
        // No patch is exported. The working tree is deliberately left untouched here (this runs on an
        // ephemeral runner; locally it must never discard a developer's uncommitted work).
        fs.rmSync(patchFile, { force: true });
      }
      const handoff = writeHandoff({ result, dir, runContext, fromAgent: 'automation-generation-agent', toAgent: 'review-agent', defaults: { outputs: ['automation-result.json'] } });
      console.log(`automation stage: ${result.status}; patch files: ${patchInfo.files.length}; handoff ${handoff.status}`);
    } else {
      result = await runClaude({ stage, prompt: loadPrompt('review'), outDir: dir, schema: handoffOutputSchema(), browserMode: 'none', secretValues });
      stampMeta(dir, runContext.meta);
      const handoff = writeHandoff({ result, dir, runContext, fromAgent: 'review-agent', toAgent: 'publisher', defaults: { outputs: ['review-result.json'] } });
      console.log(`review stage: ${result.status}; handoff ${handoff.status}`);
    }
  } finally {
    if (secretsFile) fs.rmSync(path.dirname(secretsFile), { recursive: true, force: true });
  }

  writeJson(path.join(dir, 'stage-run.json'), {
    stage, startedAt: started, finishedAt: new Date().toISOString(), status: result.status, reason: result.reason || null,
    turns: result.turns ?? null, costUsd: result.costUsd ?? null, authMethod: result.authMethod, limits: result.limits || null
  });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${result.status}\n`);
  // A failed/pending stage is a reportable outcome, not a crash: the publisher reads stage-run.json.
  process.exitCode = result.status === 'OK' ? 0 : 3;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
