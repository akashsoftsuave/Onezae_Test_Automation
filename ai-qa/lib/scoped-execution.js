'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { executeWithCorrections, buildTestEnv, findMissingAutomationFiles } = require('./scoped-run');
const { buildTagIndex } = require('./classify');
const { preflightFixtures } = require('./synthetic-fixtures');
const { collectPatch, verifyPatch } = require('./patch-tools');
const { validate } = require('./schemas');
const { protectEvidence } = require('./evidence-guard');
const { writeJson, ensureDir, REPO_ROOT } = require('./util');

/**
 * ONE scoped execution of the requested scenarios against the checkout, shared by the execution job
 * (scripts/run-scoped-tests.js) and every re-execution of the review-correction loop, so both go through exactly the same
 * runner, environment filtering, zero-scenario protection, patch export and identity record.
 *
 * It writes (under `outDir`): execution-summary.json, final.patch (the cumulative, verified automation patch of the checkout)
 * and patch-identity.json (the sha256 of exactly the code that was executed).
 */

const sha256Text = (text) => crypto.createHash('sha256').update(text).digest('hex');

function gitHead(repoRoot) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(); } catch { return null; }
}

async function runScopedExecution({
  runContext, automation, manualResults, requirements, limits, outDir, maxCorrections, corrector = null,
  baseEnv = process.env, secretValues = [], repoRoot = REPO_ROOT, log = console.log, runner, saver
}) {
  ensureDir(outDir);
  const tagIndex = buildTagIndex({ automationResult: automation, manualResults, requirements });
  const summary = { meta: runContext.meta, finalStatus: 'NOT_RUN', attempts: [], corrections: { used: 0, max: maxCorrections }, notes: [] };
  const tags = automation.executionTags;
  const paths = automation.executionPaths.length > 0 ? automation.executionPaths : runContext.moduleConfig.featureFiles;

  const missingFiles = findMissingAutomationFiles({ repoRoot, executionPaths: paths, declaredFiles: (automation.filesChanged || []).map((f) => f.path) });
  if (automation.decision === 'BLOCKED' || tags.length === 0) {
    summary.notes.push('No scenarios were selected for execution (automation decision BLOCKED or no execution tags).');
  } else if (missingFiles.length > 0) {
    // The patch was not applied (missing, empty or rejected): nothing real exists to execute. Never run, never PASSED.
    summary.finalStatus = 'ERROR';
    summary.notes.push(`Nothing was executed: ${missingFiles.length} declared or selected automation file(s) are missing from the checkout (the automation patch was not applied): ${missingFiles.slice(0, 5).join(', ')}`.slice(0, 500));
  } else {
    // AI_QA_DATA_OPERATIONS tells the trusted test-data lifecycle (support/testRecords.js) which data operations the issue
    // authorised. It is always set from the validated issue context (never from the environment of the caller), and read-only
    // when the scope says nothing, so generated automation cannot create, change or delete anything the issue did not allow.
    const childEnv = buildTestEnv({ ...baseEnv, AI_QA_DATA_OPERATIONS: runContext.authorizedOperations.join(','), BASE_URL: baseEnv.BASE_URL || baseEnv.QA_BASE_URL, HEADLESS: baseEnv.HEADLESS || 'true' });
    // Names only, never values: which scenarios need an approved synthetic fixture that is not provisioned (the Before hook blocks them).
    const features = paths.filter((p) => runContext.moduleConfig.featureFiles.includes(p) && fs.existsSync(path.join(repoRoot, p))).map((p) => ({ file: p, text: fs.readFileSync(path.join(repoRoot, p), 'utf8') }));
    const fixtureNotes = preflightFixtures({ features, executionTags: tags, env: childEnv }).notes;
    for (const note of fixtureNotes) log(note);
    const result = await executeWithCorrections({
      paths, tags, allowedPaths: runContext.moduleConfig.featureFiles, tagIndex, maxCorrections,
      // A failure-correction session is a Claude session in the same job as the QA credentials: it must not be able to read RAW output of
      // the run that just finished (reports, screenshots, videos), so the evidence is sanitised and the scratch directories removed first.
      corrector: corrector ? async (request) => { protectEvidence({ repoRoot, dirs: [outDir], secretValues, env: baseEnv }); return corrector(request); } : (async () => ({ status: 'SKIPPED' })), executionDir: outDir, env: childEnv, secretValues, repoRoot,
      ...(runner ? { runner } : {}), ...(saver ? { saver } : {})
    });
    Object.assign(summary, { finalStatus: result.finalStatus, attempts: result.attempts, corrections: result.corrections, notes: [...fixtureNotes, ...result.notes] });
  }

  const verdict = validate('execution-summary', summary);
  if (!verdict.valid) throw new Error(`Internal error: execution summary invalid: ${verdict.errors.join('; ')}`);
  writeJson(path.join(outDir, 'execution-summary.json'), summary);

  // The cumulative automation patch of the checkout against the checked-out base commit, plus the identity of exactly that code.
  const finalPatch = path.join(outDir, 'final.patch');
  const patch = { exported: false, empty: true, files: [], sha256: null, error: null };
  try {
    const info = collectPatch({ repoRoot, allowedPrefixes: runContext.writablePaths, outFile: finalPatch });
    const check = verifyPatch({ patchFile: finalPatch, allowedPrefixes: runContext.writablePaths });
    if (check.problems.length > 0) throw new Error(check.problems.join('; '));
    const body = fs.readFileSync(finalPatch, 'utf8');
    Object.assign(patch, { exported: true, empty: info.empty, files: check.files, sha256: sha256Text(body) });
    writeJson(path.join(outDir, 'patch-identity.json'), {
      meta: runContext.meta, finalPatchSha256: patch.sha256, bytes: Buffer.byteLength(body), files: check.files.slice(0, 60), empty: info.empty,
      commitSha: gitHead(repoRoot), executedAt: new Date().toISOString()
    });
    log(`final patch: ${info.files.length} file(s)${info.empty ? ' (empty)' : ''}`);
  } catch (error) {
    patch.error = error.message;
    fs.rmSync(finalPatch, { force: true });
    fs.rmSync(path.join(outDir, 'patch-identity.json'), { force: true });
    log(`final patch not exported: ${error.message}`);
  }
  return { summary, patch };
}

module.exports = { runScopedExecution, sha256Text };
