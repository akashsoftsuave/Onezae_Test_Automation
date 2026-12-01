'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { verifyPatch, meaningfulAutomationFiles } = require('./patch-tools');
const { REPO_ROOT } = require('./util');

const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,100}$/;

/**
 * Where a generated pull request goes. The branch the workflow was run on is the branch whose code was checked out, tested
 * and patched, so it is the ONLY legitimate pull-request base: generated automation is branched from it and proposed back
 * into it (the clean POC branch in the POC, the default branch otherwise). Refusing any other base means a run on the POC
 * branch can never open a pull request against `main`, and a run on `main` can never target some other branch.
 */
function assertPublishRouting({ baseBranch, checkoutRef, checkoutRefType }) {
  if (typeof baseBranch !== 'string' || !BRANCH_NAME.test(baseBranch)) throw new Error('the pull-request base branch is missing or not a valid branch name');
  if (checkoutRefType && checkoutRefType !== 'branch') throw new Error(`the workflow ran on a ${String(checkoutRefType).slice(0, 20)}, not a branch; a pull request needs a branch to branch from`);
  if (checkoutRef && checkoutRef !== baseBranch) throw new Error(`the pull-request base "${baseBranch}" is not the branch the code was checked out from ("${String(checkoutRef).slice(0, 100)}")`);
}

/**
 * Publishing mechanics (branch + commit + push + draft PR, and the sticky issue comment). It runs in a dedicated job
 * whose only secret is the job-scoped GITHUB_TOKEN. It never merges, never closes the issue, and re-verifies the
 * patch itself instead of trusting the agent jobs.
 *
 * WHETHER to publish code is decided elsewhere, once, by `decidePublishing` (publish-decision.js). This module only
 * acts on that verdict. It never decides on its own, and QA reports are NEVER committed: they stay in the GitHub
 * Actions artifacts and are referenced from the issue comment. The only thing that may ever be committed is the
 * verified automation patch (paths restricted to the writable automation areas).
 */

/**
 * Plans the code publication. `plan.create` is true only when the eligibility decision said so AND the patch
 * re-verifies and covers exactly the files the decision reported. Anything else is a plan that does nothing.
 */
function planPublish({ decision, issueNumber, runId, outRoot, writablePaths }) {
  if (!/^\d+$/.test(String(issueNumber)) || !/^[A-Za-z0-9._-]{1,40}$/.test(String(runId))) throw new Error('Invalid issue number or run id');
  const plan = { create: false, branch: null, patch: null, reasons: [] };

  if (!decision || decision.createPr !== true) {
    plan.reasons.push(decision && decision.primaryReason ? decision.primaryReason.code : 'ELIGIBILITY_UNDETERMINED');
    return plan;
  }

  const patchFile = path.join(outRoot, 'execution', 'final.patch');
  if (!fs.existsSync(patchFile) || fs.readFileSync(patchFile, 'utf8').trim().length === 0) {
    plan.reasons.push('the final patch is empty');
    return plan;
  }
  const verdict = verifyPatch({ patchFile, allowedPrefixes: writablePaths });
  if (verdict.problems.length > 0) {
    plan.reasons.push(`patch rejected: ${verdict.problems.join('; ')}`);
    return plan;
  }
  // The patch that is published must be byte-for-byte the patch the decision evaluated (executed, reviewed and approved).
  if (decision.patch && decision.patch.sha256 && require('node:crypto').createHash('sha256').update(fs.readFileSync(patchFile, 'utf8')).digest('hex') !== decision.patch.sha256) {
    plan.reasons.push('the final patch changed after the eligibility decision (sha256 mismatch)');
    return plan;
  }
  if (meaningfulAutomationFiles(fs.readFileSync(patchFile, 'utf8')).length === 0) {
    plan.reasons.push('the patch changes no automation source with real content (a pull request is only for meaningful automation changes)');
    return plan;
  }
  const reported = new Set((decision.patch && decision.patch.files) || []);
  if (verdict.files.length === 0 || verdict.files.length !== reported.size || !verdict.files.every((f) => reported.has(f))) {
    plan.reasons.push('the patch does not match the files the eligibility decision approved');
    return plan;
  }
  return { create: true, branch: `ai-qa/issue-${issueNumber}-${runId}`, patch: { file: patchFile, files: verdict.files }, reasons: [] };
}

function defaultExec(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024, ...options });
}

/**
 * Executes the plan. `exec` is injectable so tests can assert every command without side effects.
 * A plan that is not `create` performs NO action at all: no branch, no staging, no commit, no push, no PR API call.
 */
function executePublish({ plan, issueNumber, runId, repository, baseBranch, checkoutRef, checkoutRefType, checkoutSha, title, bodyFile, exec = defaultExec, dryRun = false }) {
  const result = { prUrl: null, branch: null, actions: [] };
  if (!plan || plan.create !== true || !plan.patch) return result;
  // Before ANY git or GitHub action: the base must be the branch this run checked out (see assertPublishRouting).
  assertPublishRouting({ baseBranch, checkoutRef, checkoutRefType });

  const run = (file, args, options) => {
    result.actions.push(`${file} ${args.join(' ')}`.slice(0, 200));
    return dryRun ? '' : exec(file, args, options);
  };

  if (checkoutSha && !dryRun) {
    // The working tree must still be the commit this run tested; the generated branch starts exactly there.
    const head = String(run('git', ['rev-parse', 'HEAD'])).trim();
    if (head !== checkoutSha) throw new Error('the checked-out commit is not the commit this workflow run tested; refusing to branch from it');
  }
  run('git', ['config', 'user.name', 'github-actions[bot]']);
  run('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  run('git', ['checkout', '-b', plan.branch, 'HEAD']);
  run('git', ['apply', '--check', plan.patch.file]);
  run('git', ['apply', plan.patch.file]);
  // Stage exactly the verified patch files, never whole directories, so nothing unrelated can ride along.
  run('git', ['add', '--', ...plan.patch.files]);
  if (!dryRun) {
    const staged = run('git', ['diff', '--cached', '--name-only']).split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
    const allowed = new Set(plan.patch.files);
    const stray = staged.filter((f) => !allowed.has(f));
    if (staged.length === 0) throw new Error('nothing was staged after applying the verified patch');
    if (stray.length > 0) throw new Error(`staged files outside the verified patch: ${stray.slice(0, 5).join(', ')}`);
  }
  run('git', ['commit', '-m', `test(ai-qa): automation for issue #${issueNumber} run ${runId} (AI-generated, review required)`]);
  run('git', ['push', 'origin', `HEAD:refs/heads/${plan.branch}`]);
  const out = run('gh', ['pr', 'create', '--draft', '--base', baseBranch, '--head', plan.branch, '--title', title, '--body-file', bodyFile, '--repo', repository]);
  result.prUrl = String(out).trim().split('\n').pop() || null;
  result.branch = plan.branch;
  return result;
}

/** Create or update the sticky comment (found by its HTML marker). Never closes or edits the issue itself. */
function upsertComment({ repository, issueNumber, bodyFile, exec = defaultExec }) {
  const marker = `<!-- ai-qa-run issue=${issueNumber} -->`;
  const listing = exec('gh', ['api', '--paginate', `repos/${repository}/issues/${issueNumber}/comments?per_page=100`, '--jq', '.[] | {id: .id, head: (.body[0:80]), type: .user.type}']) || '';
  const existing = String(listing).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const mine = existing.find((c) => typeof c.head === 'string' && c.head.startsWith(marker) && c.type === 'Bot');
  if (mine) {
    exec('gh', ['api', '--method', 'PATCH', `repos/${repository}/issues/comments/${mine.id}`, '--field', `body=@${bodyFile}`]);
    return { action: 'updated', id: mine.id };
  }
  exec('gh', ['api', '--method', 'POST', `repos/${repository}/issues/${issueNumber}/comments`, '--field', `body=@${bodyFile}`]);
  return { action: 'created' };
}

module.exports = { planPublish, executePublish, upsertComment, assertPublishRouting };
