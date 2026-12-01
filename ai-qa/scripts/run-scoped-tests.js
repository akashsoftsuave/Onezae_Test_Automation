#!/usr/bin/env node
'use strict';

/**
 * Scoped execution of the module's automation with bounded correction.
 *
 * Runs ONLY the scenario tags in automation-result.json (never the full regression suite) through
 * the existing Cucumber runner and report generator, classifies every failure, and allows at most
 * `maxCorrectionAttempts` correction sessions for genuine automation-code defects. The correction
 * session is a separate Claude process that never receives QA credentials.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadRunContext, configuredSecretValues } = require('../lib/run-context');
const { executeWithCorrections, buildTestEnv } = require('../lib/scoped-run');
const { assessQaUrl } = require('../lib/origins');
const { buildTagIndex } = require('../lib/classify');
const { runClaude } = require('../lib/claude-runner');
const { collectPatch, verifyPatch } = require('../lib/patch-tools');
const { validate } = require('../lib/schemas');
const { readJson, writeJson, ensureDir, REPO_ROOT } = require('../lib/util');

async function main() {
  // The QA credentials are in this job's environment: the same host policy as the browser jobs applies before any test runs.
  const policy = assessQaUrl(process.env.QA_BASE_URL);
  if (!policy.ok) throw new Error('QA URL policy: ' + policy.reasons.join('; '));
  const runContext = loadRunContext();
  const secretValues = configuredSecretValues();
  const outDir = path.join(REPO_ROOT, 'ai-qa-out', 'execution');
  ensureDir(outDir);
  const limits = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'), 'utf8'));
  const automation = readJson(path.join(REPO_ROOT, 'ai-qa-out', 'automation', 'automation-result.json'));
  const manualResults = readJson(path.join(REPO_ROOT, 'ai-qa-out', 'manual', 'manual-execution-results.json'));
  const requirements = readJson(path.join(REPO_ROOT, 'ai-qa-out', 'manual', 'requirements.json'));
  const tagIndex = buildTagIndex({ automationResult: automation, manualResults, requirements });

  const summary = { meta: runContext.meta, finalStatus: 'NOT_RUN', attempts: [], corrections: { used: 0, max: limits.maxCorrectionAttempts }, notes: [] };
  const tags = automation.executionTags;
  const paths = automation.executionPaths.length > 0 ? automation.executionPaths : runContext.moduleConfig.featureFiles;

  if (automation.decision === 'BLOCKED' || tags.length === 0) {
    summary.notes.push('No scenarios were selected for execution (automation decision BLOCKED or no execution tags).');
  } else {
    const corrector = async ({ attempt, failures }) => {
      const analysis = {
        attempt,
        instruction: 'Fix ONLY genuine automation-code defects. Never weaken, skip or re-label an assertion. If the application is at fault, change nothing and say so.',
        failures: failures.map((f) => ({ scenario: f.scenario, tags: f.tags, step: f.step, message: f.message, classification: f.classification, confidence: f.confidence, rationale: f.rationale }))
      };
      writeJson(path.join(outDir, `failure-analysis-${attempt}.json`), analysis);
      const prompt = fs.readFileSync(path.join(REPO_ROOT, 'ai-qa', 'prompts', 'correction.md'), 'utf8').replace('{{ANALYSIS_FILE}}', `ai-qa-out/execution/failure-analysis-${attempt}.json`).replace('{{ATTEMPT}}', String(attempt));
      return runClaude({ stage: 'correction', prompt, outDir: path.join(outDir, `correction-${attempt}`), browserMode: 'none', secretValues });
    };
    const childEnv = buildTestEnv({ ...process.env, BASE_URL: process.env.BASE_URL || process.env.QA_BASE_URL, HEADLESS: process.env.HEADLESS || 'true' });
    const result = await executeWithCorrections({
      paths, tags, allowedPaths: runContext.moduleConfig.featureFiles, tagIndex, maxCorrections: limits.maxCorrectionAttempts,
      corrector, executionDir: outDir, env: childEnv, secretValues
    });
    Object.assign(summary, { finalStatus: result.finalStatus, attempts: result.attempts, corrections: result.corrections, notes: result.notes });
  }

  const verdict = validate('execution-summary', summary);
  if (!verdict.valid) throw new Error(`Internal error: execution summary invalid: ${verdict.errors.join('; ')}`);
  writeJson(path.join(outDir, 'execution-summary.json'), summary);

  // Final cumulative patch (automation patch + any corrections) against the checked-out base commit.
  const finalPatch = path.join(outDir, 'final.patch');
  try {
    const info = collectPatch({ allowedPrefixes: runContext.writablePaths, outFile: finalPatch });
    const check = verifyPatch({ patchFile: finalPatch, allowedPrefixes: runContext.writablePaths });
    if (check.problems.length > 0) throw new Error(check.problems.join('; '));
    console.log(`final patch: ${info.files.length} file(s)${info.empty ? ' (empty)' : ''}`);
  } catch (error) {
    fs.rmSync(finalPatch, { force: true });
    console.error(`final patch not exported: ${error.message}`);
  }

  const last = summary.attempts[summary.attempts.length - 1];
  console.log(`execution: ${summary.finalStatus}; attempts ${summary.attempts.length}; corrections ${summary.corrections.used}/${summary.corrections.max}${last ? `; last totals ${JSON.stringify(last.totals)}` : ''}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${summary.finalStatus}\n`);
  process.exitCode = summary.finalStatus === 'ERROR' ? 1 : 0;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
