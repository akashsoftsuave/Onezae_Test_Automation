#!/usr/bin/env node
'use strict';

/**
 * Publishing CLI (runs only in the publish-results job).
 *   node ai-qa/scripts/publish.js --issue N --run-id ID --repository owner/name --base main [--dry-run]
 *
 *  1. DECIDE: `decidePublishing` evaluates facts (job results, validated artifacts, the real final patch) and says
 *     COMMENT_ONLY or COMMENT_AND_DRAFT_PR. This happens BEFORE any branch, staging, commit, push or PR API call.
 *  2. Only when the verdict is COMMENT_AND_DRAFT_PR: branch + commit of the verified automation patch + DRAFT PR.
 *  3. Always: the decision is stored as `ai-qa-out/publishing/publishing-decision.json` (uploaded as a workflow
 *     artifact) and the full execution summary is posted as the sticky comment on the original issue.
 * It never merges, never closes the issue, and never commits QA reports (they stay in Actions artifacts).
 */

const fs = require('node:fs');
const path = require('node:path');
const { planPublish, executePublish, upsertComment } = require('../lib/publish');
const { decidePublishing, sanitizeDecision } = require('../lib/publish-decision');
const { renderComment } = require('../lib/comment');
const { redactText } = require('../lib/sanitize');
const { appendStepSummary, annotate } = require('../lib/status');
const { parseArgs, readJson, REPO_ROOT } = require('../lib/util');

function main() {
  const args = parseArgs(process.argv.slice(2), { booleans: ['dry-run', 'no-pr'] });
  const outRoot = path.resolve(REPO_ROOT, 'ai-qa-out');
  const modules = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
  const needs = process.env.AI_QA_NEEDS_JSON ? JSON.parse(process.env.AI_QA_NEEDS_JSON) : {};
  const dryRun = Boolean(args['dry-run']);
  const stopAfter = process.env.AI_QA_STOP_AFTER || '';
  const tmp = path.join(process.env.RUNNER_TEMP || require('node:os').tmpdir(), `ai-qa-publish-${args['run-id']}`);
  fs.mkdirSync(tmp, { recursive: true });

  // 1. Eligibility - never throws, fails closed.
  const decision = decidePublishing({ needs, outRoot, issueNumber: args.issue, runId: args['run-id'], writablePaths: modules.writablePaths, stopAfter });
  console.log(`publishing decision: ${decision.decision} (PR status ${decision.prStatus}) - ${decision.primaryReason.code}`);

  // 2. Branch / commit / draft PR - only for an eligible code change.
  let outcome = { prUrl: null, branch: null };
  const blockers = [];
  const reviewFile = path.join(outRoot, 'review', 'review-result.json');
  const review = fs.existsSync(reviewFile) ? readJson(reviewFile) : null;
  const loopFile = path.join(outRoot, 'review-loop', 'review-loop-summary.json');
  const loop = fs.existsSync(loopFile) ? readJson(loopFile) : null;
  const loopLines = loop && Array.isArray(loop.attempts)
    ? [`Review-driven correction: ${redactText(String(loop.finalOutcome)).slice(0, 30)} after ${Number(loop.attemptsUsed) || 0} attempt(s); the first review requested changes, the corrected code was re-executed and independently re-reviewed.`]
    : [];

  if (decision.createPr && !args['no-pr']) {
    try {
      const plan = planPublish({ decision, issueNumber: args.issue, runId: args['run-id'], outRoot, writablePaths: modules.writablePaths });
      for (const reason of plan.reasons) blockers.push(`Publishing: ${redactText(reason).slice(0, 300)}`);
      if (plan.create) {
        const bodyFile = path.join(tmp, 'pr-body.md');
        const reviewLine = review ? `Review status: **${review.status}**. ${redactText(review.summary).slice(0, 400)}` : 'Review did not run or did not complete.';
        fs.writeFileSync(bodyFile, [
          `AI-generated automation for #${args.issue} (workflow run ${args['run-id']}).`, '',
          `Files: ${plan.patch.files.map((f) => `\`${f}\``).join(', ')}`, '',
          reviewLine, '',
          ...loopLines, '',
          'QA reports, execution results and the review are in the workflow run artifacts (linked from the issue comment); they are not committed.', '',
          '**Human review is required.** Nothing was merged and the issue was not closed. Review the automation changes against `.github/copilot-instructions.md` before merging.', '',
          `Closes nothing. Related: #${args.issue}`, '',
          '🤖 Generated with [Claude Code](https://claude.com/claude-code)'
        ].join('\n'), 'utf8');
        outcome = executePublish({
          plan, issueNumber: args.issue, runId: args['run-id'], repository: args.repository, baseBranch: args.base,
          // What the workflow really checked out (GitHub-provided, never user input): the PR base must be that branch.
          checkoutRef: process.env.GITHUB_REF_NAME, checkoutRefType: process.env.GITHUB_REF_TYPE, checkoutSha: process.env.GITHUB_SHA,
          title: `test(ai-qa): automation for issue #${args.issue} (draft)`, bodyFile, dryRun
        });
      }
    } catch (error) {
      blockers.push(`Publishing: branch/PR creation failed (${redactText(error.message).slice(0, 200)})`);
    }
  }

  // 3. Record the decision (a workflow artifact) and post the comment.
  const record = { schemaVersion: '1.0.0', ...sanitizeDecision(decision), pullRequest: { created: Boolean(outcome.prUrl), url: outcome.prUrl || null, branch: outcome.branch || null } };
  fs.mkdirSync(path.join(outRoot, 'publishing'), { recursive: true });
  fs.writeFileSync(path.join(outRoot, 'publishing', 'publishing-decision.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');

  const body = renderComment({
    issueNumber: Number(args.issue), runId: args['run-id'], repository: args.repository, serverUrl: process.env.GITHUB_SERVER_URL || 'https://github.com',
    needs, outRoot, decision, prUrl: outcome.prUrl || undefined, branch: outcome.branch || undefined, baseBranch: outcome.prUrl ? args.base : undefined, extraBlockers: blockers,
    stopAfter: stopAfter || undefined
  });
  // Job completion is not delivery: the job summary says plainly whether the automation was delivered.
  const delivered = Boolean(outcome.prUrl);
  const reason = record.primaryReason ? record.primaryReason.code : 'UNKNOWN';
  let headline = `**NOT DELIVERED** — \`${reason}\`. All workflow jobs may be green; that only means they completed, not that automation was delivered.`;
  if (delivered) headline = `**DELIVERED** — draft pull request ${outcome.prUrl} targeting \`${args.base}\`.`;
  else if (record.prStatus === 'NOT_REQUIRED') headline = '**NOT DELIVERED (not required)** — existing automation already covers the requirements.';
  appendStepSummary([
    '### Automation delivery',
    '',
    headline,
    ...(loop && Array.isArray(loop.attempts) ? ['', `Review-driven correction: **${loop.finalOutcome}** after ${loop.attemptsUsed}/${loop.maxAttempts} attempt(s); final review verdict **${loop.finalVerdict}**.`] : [])
  ]);
  if (!delivered && record.prStatus !== 'NOT_REQUIRED') annotate('warning', `Automation was NOT delivered (${reason}); jobs completing is not delivery.`);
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
