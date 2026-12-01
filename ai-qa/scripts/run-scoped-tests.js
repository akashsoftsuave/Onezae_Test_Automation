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
const { executeWithCorrections, buildTestEnv, findMissingAutomationFiles } = require('../lib/scoped-run');
const { assessQaUrl } = require('../lib/origins');
const { buildTagIndex } = require('../lib/classify');
const { preflightFixtures } = require('../lib/synthetic-fixtures');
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

  const missingFiles = findMissingAutomationFiles({ repoRoot: REPO_ROOT, executionPaths: paths, declaredFiles: (automation.filesChanged || []).map((f) => f.path) });
  if (automation.decision === 'BLOCKED' || tags.length === 0) {
    summary.notes.push('No scenarios were selected for execution (automation decision BLOCKED or no execution tags).');
  } else if (missingFiles.length > 0) {
    // The patch was not applied (missing, empty or rejected): nothing real exists to execute. Never run, never PASSED.
    summary.finalStatus = 'ERROR';
    summary.notes.push(`Nothing was executed: ${missingFiles.length} declared or selected automation file(s) are missing from the checkout (the automation patch was not applied): ${missingFiles.slice(0, 5).join(', ')}`.slice(0, 500));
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
    // AI_QA_DATA_OPERATIONS tells the trusted test-data lifecycle (support/testRecords.js) which data operations the issue
    // authorised. It is always set from the validated issue context (never from the environment of the caller), and read-only
    // when the scope says nothing, so generated automation cannot create, change or delete anything the issue did not allow.
    const childEnv = buildTestEnv({ ...process.env, AI_QA_DATA_OPERATIONS: runContext.authorizedOperations.join(','), BASE_URL: process.env.BASE_URL || process.env.QA_BASE_URL, HEADLESS: process.env.HEADLESS || 'true' });
    // Report, before anything runs, which scenarios need an approved synthetic fixture that is not provisioned. The Before hook
    // (support/hooks.js) is what actually blocks them; these are the names only, never the values.
    const features = paths.filter((p) => runContext.moduleConfig.featureFiles.includes(p) && fs.existsSync(path.join(REPO_ROOT, p))).map((p) => ({ file: p, text: fs.readFileSync(path.join(REPO_ROOT, p), 'utf8') }));
    const fixtureNotes = preflightFixtures({ features, executionTags: tags, env: childEnv }).notes;
    for (const note of fixtureNotes) console.log(note);
    const result = await executeWithCorrections({
      paths, tags, allowedPaths: runContext.moduleConfig.featureFiles, tagIndex, maxCorrections: limits.maxCorrectionAttempts,
      corrector, executionDir: outDir, env: childEnv, secretValues
    });
    Object.assign(summary, { finalStatus: result.finalStatus, attempts: result.attempts, corrections: result.corrections, notes: [...fixtureNotes, ...result.notes] });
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
