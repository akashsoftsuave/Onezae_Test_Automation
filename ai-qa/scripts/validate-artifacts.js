#!/usr/bin/env node
'use strict';

/**
 * Artifact validator. Used by agents (self-check), by the validation job (hard gate) and by tests.
 *
 *   node ai-qa/scripts/validate-artifacts.js --stage manual     [--dir ai-qa-out/manual]
 *   node ai-qa/scripts/validate-artifacts.js --stage automation [--dir ai-qa-out/automation] [--manual-dir ai-qa-out/manual]
 *   node ai-qa/scripts/validate-artifacts.js --stage review     [--dir ai-qa-out/review]     [--manual-dir ai-qa-out/manual]
 *   node ai-qa/scripts/validate-artifacts.js --stage manual --finalize   (gate: also writes reports + manifest)
 *
 * Exit code 1 when any error is found. Errors never contain secret values.
 */

const fs = require('node:fs');
const path = require('node:path');
const { validateManualStage } = require('../lib/cross-validate');
const { validateAutomationStage, validateReviewStage } = require('../lib/stage-validate');
const { loadRunContext, configuredSecretValues } = require('../lib/run-context');
const { buildManifest } = require('../lib/manifest');
const { validate } = require('../lib/schemas');
const { generateManualReports } = require('../lib/reports');
const { appendStepSummary, annotate } = require('../lib/status');
const { parseArgs, readJson, writeJson, REPO_ROOT } = require('../lib/util');

function main() {
  const args = parseArgs(process.argv.slice(2), { booleans: ['finalize', 'no-run-context', 'no-audit'] });
  const stage = args.stage;
  if (!['manual', 'automation', 'review'].includes(stage)) throw new Error('--stage must be manual, automation or review');
  const dir = path.resolve(REPO_ROOT, args.dir || `ai-qa-out/${stage}`);
  const manualDir = path.resolve(REPO_ROOT, args['manual-dir'] || 'ai-qa-out/manual');
  const runContext = args['no-run-context'] ? null : loadRunContext();
  const secretValues = configuredSecretValues();

  let outcome;
  if (stage === 'manual') {
    outcome = validateManualStage({
      dir, runContext,
      maxScenarios: runContext?.limits?.maxScenarios ?? 5,
      maxBrowserActions: runContext?.limits?.maxBrowserActions ?? 120,
      secretValues, requireAudit: !args['no-audit'], requireQuarantine: process.env.GITHUB_ACTIONS === 'true' && !args['no-run-context']
    });
  } else if (stage === 'automation') {
    outcome = validateAutomationStage({ dir, manualDir, runContext, secretValues });
  } else {
    // The trusted integrity verification (written by the pipeline before the review) is the source of truth for ARTIFACT_INTEGRITY.
    const trusted = path.resolve(REPO_ROOT, 'ai-qa-out', 'integrity', 'integrity-verification.json');
    const integrity = fs.existsSync(trusted) && !args['no-run-context'] ? readJson(trusted) : null;
    outcome = validateReviewStage({ dir, manualDir, runContext, secretValues, integrity });
  }

  const { errors, warnings } = outcome;
  for (const w of warnings) console.log(`WARN  ${w}`);
  for (const e of errors) console.log(`ERROR ${e}`);
  console.log(`${stage} artifacts: ${errors.length === 0 ? 'VALID' : `INVALID (${errors.length} error(s))`}`);

  if (args.finalize) {
    // Visible on the run page even though the validation step itself is continue-on-error.
    appendStepSummary([
      `### ${stage} artifacts: ${errors.length === 0 ? 'PASSED' : 'INVALID'}`,
      errors.length === 0 ? 'The artifacts passed schema, evidence, traceability and sensitive-data validation and may be handed to the next agent.' : 'The artifacts failed validation. **Downstream agents are blocked and these files are not published as validated inputs.**',
      ...errors.slice(0, 20).map((e) => `- ${e.split('|').join('/').slice(0, 300)}`)
    ]);
    if (errors.length > 0) annotate('error', `${stage} artifacts are INVALID (${errors.length} error(s)). Downstream agents are blocked.`);
  }

  if (args.finalize && stage === 'manual') {
    if (errors.length === 0) generateManualReports({ dir, data: outcome.data });
    const manifest = buildManifest({ dir, stage, meta: runContext.meta, validation: { passed: errors.length === 0, errors: errors.slice(0, 50), warnings: warnings.slice(0, 50) } });
    const verdict = validate('artifact-manifest', manifest);
    if (!verdict.valid) throw new Error(`Internal error: manifest invalid: ${verdict.errors.join('; ')}`);
    writeJson(path.join(dir, 'artifact-manifest.json'), manifest);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `valid=${errors.length === 0}\n`);
  }
  process.exitCode = errors.length === 0 ? 0 : 1;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
