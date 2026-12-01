#!/usr/bin/env node
'use strict';

/**
 * Reports the verdict of the (already validated) independent review and whether a review-driven correction can help.
 *   node ai-qa/scripts/review-status.js
 * Outputs (GITHUB_OUTPUT): status = APPROVED | CHANGES_REQUIRED | BLOCKED | NONE, correctable = true | false, reason.
 * It decides nothing about publishing: it only gates the optional correction job.
 */

const fs = require('node:fs');
const path = require('node:path');
const { classifyReview } = require('../lib/review-findings');
const { readJson, REPO_ROOT } = require('../lib/util');

const file = path.join(REPO_ROOT, 'ai-qa-out', 'review', 'review-result.json');
let status = 'NONE';
let correctable = false;
let reason = 'NO_REVIEW';
try {
  if (fs.existsSync(file)) {
    const review = readJson(file);
    const modules = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
    const classified = classifyReview(review, { writablePaths: modules.writablePaths });
    status = review.status;
    correctable = classified.correctable;
    reason = classified.reason;
  }
} catch {
  status = 'NONE';
  reason = 'UNREADABLE_REVIEW';
}
console.log(`review status: ${status}; correctable: ${correctable} (${reason})`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${status}\ncorrectable=${correctable}\nreason=${reason}\n`);
