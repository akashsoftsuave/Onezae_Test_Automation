#!/usr/bin/env node
'use strict';

/**
 * Review-driven correction loop (job "review-correction").
 *
 *   node ai-qa/scripts/review-correct-loop.js
 *
 * Starts from a review that returned CHANGES_REQUIRED, and for at most `maxReviewCorrectionAttempts` attempts: corrects the
 * automation source with the existing correction agent, re-executes the scoped scenarios, verifies integrity deterministically
 * and re-reviews independently. See lib/review-loop.js. The job holds the QA credentials only for the scoped re-execution; every
 * Claude session is a separate process with a scrubbed environment (lib/claude-runner.js) and never receives them.
 *
 * It never publishes anything. Whether a draft PR is created is decided afterwards by the publishing decision from the final,
 * validated artifacts.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadRunContext, configuredSecretValues } = require('../lib/run-context');
const { assessQaUrl } = require('../lib/origins');
const { runScopedExecution } = require('../lib/scoped-execution');
const { runReviewLoop } = require('../lib/review-loop');
const { appendStepSummary, annotate } = require('../lib/status');
const { receiveSecrets } = require('../lib/secret-handover');
const { readJson, REPO_ROOT } = require('../lib/util');

async function main() {
  receiveSecrets(); // the workflow hands the QA credentials over stdin, not through this process's environment (lib/secret-handover.js)
  const policy = assessQaUrl(process.env.QA_BASE_URL);
  if (!policy.ok) throw new Error('QA URL policy: ' + policy.reasons.join('; '));
  const runContext = loadRunContext();
  const secretValues = configuredSecretValues();
  const outRoot = path.join(REPO_ROOT, 'ai-qa-out');
  const limits = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'limits.json'));
  const automation = readJson(path.join(outRoot, 'automation', 'automation-result.json'));
  const manualResults = readJson(path.join(outRoot, 'manual', 'manual-execution-results.json'));
  const requirements = readJson(path.join(outRoot, 'manual', 'requirements.json'));

  // Re-execution: same runner and zero-scenario protection as the execution job. No failure-correction sessions inside the loop;
  // a failing re-execution is handed to the next review-correction attempt as an execution finding.
  const executeScoped = ({ outDir }) => runScopedExecution({ runContext, automation, manualResults, requirements, limits, outDir, maxCorrections: 0, corrector: null, secretValues });

  const summary = await runReviewLoop({
    outRoot, runContext, limits, executeScoped, secretValues,
    correctionPromptFile: path.join(REPO_ROOT, 'ai-qa', 'prompts', 'review-correction.md'),
    reviewPromptFile: path.join(REPO_ROOT, 'ai-qa', 'prompts', 'review.md')
  });

  console.log(`review loop: ${summary.finalOutcome}; final verdict ${summary.finalVerdict}; attempts ${summary.attemptsUsed}/${summary.maxAttempts}; spent ${summary.spentUsd} of ${summary.budgetUsd} USD`);
  console.log(`  ${summary.stopReason}`);
  for (const a of summary.attempts) console.log(`  attempt ${a.attempt}: ${a.outcome}; files ${a.correctedFiles.join(', ') || 'none'}; execution ${a.execution ? `${a.execution.finalStatus} (${a.execution.passed}/${a.execution.scenarios})` : 'not run'}; review ${a.reviewVerdict}`);
  appendStepSummary([
    '### Review-driven correction loop',
    '',
    `**Outcome: ${summary.finalOutcome}** · final review verdict **${summary.finalVerdict}** · attempts ${summary.attemptsUsed}/${summary.maxAttempts} · spent ${summary.spentUsd} of ${summary.budgetUsd} USD`,
    '',
    `${summary.stopReason}`,
    '',
    '| Attempt | Outcome | Corrected files | Re-execution | Integrity | Review |',
    '|---|---|---|---|---|---|',
    ...summary.attempts.map((a) => `| ${a.attempt} | ${a.outcome} | ${a.correctedFiles.map((f) => `\`${f}\``).join(', ') || '—'} | ${a.execution ? `${a.execution.finalStatus} (${a.execution.passed}/${a.execution.scenarios})` : '—'} | ${a.integrity} | ${a.reviewVerdict} |`),
    '',
    summary.finalOutcome === 'APPROVED'
      ? '_The job completing does not mean delivery: a draft pull request is created only by the publishing decision, from the final validated patch._'
      : '**Not delivered:** unresolved findings remain; no pull request will be created (they are listed in the issue comment).'
  ]);
  if (summary.finalOutcome !== 'APPROVED') annotate('warning', `Review correction loop ended ${summary.finalOutcome}: ${summary.stopReason}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `outcome=${summary.finalOutcome}\nverdict=${summary.finalVerdict}\nattempts=${summary.attemptsUsed}\n`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
