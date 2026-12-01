#!/usr/bin/env node
'use strict';

/**
 * Publishing CLI (runs only in the publish-results job).
 *   node ai-qa/scripts/publish.js --issue N --run-id ID --repository owner/name --base main [--dry-run]
 * 1. plans the branch/PR (re-verifying the patch), 2. opens a DRAFT PR if there are meaningful
 * changes, 3. renders and upserts the sticky issue comment. It never merges and never closes the issue.
 */

const fs = require('node:fs');
const path = require('node:path');
const { planPublish, executePublish, upsertComment } = require('../lib/publish');
const { renderComment } = require('../lib/comment');
const { redactText } = require('../lib/sanitize');
const { parseArgs, readJson, REPO_ROOT } = require('../lib/util');

function main() {
  const args = parseArgs(process.argv.slice(2), { booleans: ['dry-run', 'no-pr'] });
  const outRoot = path.resolve(REPO_ROOT, 'ai-qa-out');
  const modules = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
  const needs = process.env.AI_QA_NEEDS_JSON ? JSON.parse(process.env.AI_QA_NEEDS_JSON) : {};
  const dryRun = Boolean(args['dry-run']);
  const tmp = path.join(process.env.RUNNER_TEMP || require('node:os').tmpdir(), `ai-qa-publish-${args['run-id']}`);
  fs.mkdirSync(tmp, { recursive: true });

  let outcome = { prUrl: null, branch: null };
  const blockers = [];
  const reviewFile = path.join(outRoot, 'review', 'review-result.json');
  const review = fs.existsSync(reviewFile) ? readJson(reviewFile) : null;

  if (!args['no-pr']) {
    const plan = planPublish({ issueNumber: args.issue, runId: args['run-id'], outRoot, writablePaths: modules.writablePaths, reportRoot: modules.reportPaths[0].replace(/\/$/, '') });
    for (const reason of plan.reasons) blockers.push(`Publishing: ${reason}`);
    if (plan.meaningful) {
      const bodyFile = path.join(tmp, 'pr-body.md');
      const reviewLine = review ? `Review status: **${review.status}**. ${redactText(review.summary).slice(0, 400)}` : 'Review did not run or did not complete.';
      fs.writeFileSync(bodyFile, [
        `AI-generated QA artifacts for #${args.issue} (workflow run ${args['run-id']}).`, '',
        reviewLine, '',
        '**Human review is required.** Nothing was merged and the issue was not closed. Review the automation changes against `.github/copilot-instructions.md` before merging.', '',
        `Closes nothing. Related: #${args.issue}`, '',
        '🤖 Generated with [Claude Code](https://claude.com/claude-code)'
      ].join('\n'), 'utf8');
      try {
        outcome = executePublish({
          plan, issueNumber: args.issue, runId: args['run-id'], repository: args.repository, baseBranch: args.base,
          title: `test(ai-qa): issue #${args.issue} QA artifacts (draft)`, bodyFile, writablePaths: modules.writablePaths,
          reportRoot: modules.reportPaths[0].replace(/\/$/, ''), dryRun
        });
      } catch (error) {
        blockers.push(`Publishing: branch/PR creation failed (${redactText(error.message).slice(0, 200)})`);
      }
    }
  }

  const body = renderComment({
    issueNumber: Number(args.issue), runId: args['run-id'], repository: args.repository, serverUrl: process.env.GITHUB_SERVER_URL || 'https://github.com',
    needs, outRoot, prUrl: outcome.prUrl || undefined, branch: outcome.branch || undefined, extraBlockers: blockers,
    stopAfter: process.env.AI_QA_STOP_AFTER || undefined
  });
  const commentFile = path.join(tmp, 'comment.md');
  fs.writeFileSync(commentFile, body, 'utf8');
  if (dryRun) {
    console.log(body);
    return;
  }
  const result = upsertComment({ repository: args.repository, issueNumber: args.issue, bodyFile: commentFile });
  console.log(`issue comment ${result.action}${outcome.prUrl ? `; draft PR ${outcome.prUrl}` : '; no PR'}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
