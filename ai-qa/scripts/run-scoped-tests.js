#!/usr/bin/env node
'use strict';

/**
 * Scoped execution of the module's automation with bounded correction.
 *
 * Runs ONLY the scenario tags in automation-result.json (never the full regression suite) through
 * the existing Cucumber runner and report generator, classifies every failure, and allows at most
 * `maxCorrectionAttempts` correction sessions for genuine automation-code defects. The correction
 * session is a separate Claude process that never receives QA credentials.
 *
 * The execution itself lives in lib/scoped-execution.js (shared with the review-correction loop).
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadRunContext, configuredSecretValues } = require('../lib/run-context');
const { assessQaUrl } = require('../lib/origins');
const { runClaude } = require('../lib/claude-runner');
const { runScopedExecution } = require('../lib/scoped-execution');
const { receiveSecrets } = require('../lib/secret-handover');
const { readJson, writeJson, ensureDir, REPO_ROOT } = require('../lib/util');

async function main() {
  receiveSecrets(); // the workflow hands the QA credentials over stdin, not through this process's environment (lib/secret-handover.js)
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

  const { summary } = await runScopedExecution({
    runContext, automation, manualResults, requirements, limits, outDir, maxCorrections: limits.maxCorrectionAttempts, corrector, secretValues
  });

  const last = summary.attempts[summary.attempts.length - 1];
  console.log(`execution: ${summary.finalStatus}; attempts ${summary.attempts.length}; corrections ${summary.corrections.used}/${summary.corrections.max}${last ? `; last totals ${JSON.stringify(last.totals)}` : ''}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${summary.finalStatus}\n`);
  process.exitCode = summary.finalStatus === 'ERROR' ? 1 : 0;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
