'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runClaude } = require('./claude-runner');
const { handoffOutputSchema } = require('./schemas');
const { writeIntegrity, bindIntegrityToReview } = require('./integrity');
const { writeHandoff } = require('./handoff');
const { stampMeta } = require('./stamp');
const { ensureDir, REPO_ROOT } = require('./util');

/**
 * One independent review session, shared by the review job (scripts/run-stage.js --stage review) and every re-review of the
 * review-correction loop.
 *
 * Order, all by the trusted pipeline:
 *   1. the integrity verification result (deterministic, already computed by the caller) is written where the READ-ONLY
 *      reviewer can read it (ai-qa-out/integrity/) - the reviewer needs no shell to know the integrity state;
 *   2. when integrity FAILED the reviewer is NOT started: unverified inputs are never reviewed, the stage is blocked;
 *   3. the reviewer runs (separate Claude session, read-only repository, may write only ai-qa-out/review/);
 *   4. `meta` is stamped, the trusted integrity result is copied next to the review as its attestation (overwriting anything the
 *      reviewer may have written there) and the ARTIFACT_INTEGRITY check is set from it.
 */
async function executeReviewStage({ runContext, outRoot, secretValues = [], integrity, runner = runClaude, promptFile = path.join(REPO_ROOT, 'ai-qa', 'prompts', 'review.md') }) {
  const dir = path.join(outRoot, 'review');
  ensureDir(dir);
  const trustedFile = path.join(outRoot, 'integrity', 'integrity-verification.json');
  writeIntegrity(trustedFile, integrity);

  let result;
  if (integrity.overall !== 'PASS') {
    const failed = integrity.checks.filter((c) => c.result === 'FAIL').map((c) => c.id);
    result = { status: 'INTEGRITY_FAILED', reason: `Artifact integrity verification failed (${failed.join(', ')}); the independent review was not started on unverified inputs.` };
  } else {
    result = await runner({ stage: 'review', prompt: fs.readFileSync(promptFile, 'utf8'), outDir: dir, schema: handoffOutputSchema(), browserMode: 'none', secretValues });
  }
  stampMeta(dir, runContext.meta);
  // The trusted result next to the review (the reviewer cannot alter it) and the integrity check taken from it.
  writeIntegrity(path.join(dir, 'integrity-verification.json'), integrity);
  writeIntegrity(trustedFile, integrity);
  if (result.status === 'OK') bindIntegrityToReview({ reviewFile: path.join(dir, 'review-result.json'), integrity });
  const handoff = writeHandoff({ result, dir, runContext, fromAgent: 'review-agent', toAgent: 'publisher', defaults: { outputs: ['review-result.json'] } });
  return { result, handoff, dir };
}

module.exports = { executeReviewStage };
