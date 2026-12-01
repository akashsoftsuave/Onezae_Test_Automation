'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { verifyPatch } = require('./patch-tools');
const { readJson, REPO_ROOT } = require('./util');

/**
 * Publishing logic (branch + draft PR + issue comment). It runs in a dedicated job whose only
 * secret is the job-scoped GITHUB_TOKEN. It never merges, never closes the issue, and re-verifies
 * the patch itself instead of trusting the agent jobs.
 */

const REPORT_FILES = [
  ['manual', 'requirement-analysis.md'], ['manual', 'manual-test-cases.md'], ['manual', 'defect-report.md'],
  ['manual', 'traceability-matrix.json'], ['automation', 'traceability-matrix.json'], ['automation', 'automation-result.json'],
  ['execution', 'execution-summary.json'], ['review', 'review-result.json']
];

function planPublish({ issueNumber, runId, repoRoot = REPO_ROOT, outRoot, writablePaths, reportRoot = 'docs/ai-qa/runs' }) {
  if (!/^\d+$/.test(String(issueNumber)) || !/^[A-Za-z0-9._-]{1,40}$/.test(String(runId))) throw new Error('Invalid issue number or run id');
  const branch = `ai-qa/issue-${issueNumber}-${runId}`;
  const reportDir = `${reportRoot}/issue-${issueNumber}/run-${runId}`;
  const patchFile = path.join(outRoot, 'execution', 'final.patch');
  const plan = { branch, reportDir, patch: null, reports: [], reasons: [] };

  if (fs.existsSync(patchFile) && fs.readFileSync(patchFile, 'utf8').trim().length > 0) {
    const verdict = verifyPatch({ patchFile, allowedPrefixes: writablePaths });
    if (verdict.problems.length > 0) plan.reasons.push(`patch rejected: ${verdict.problems.join('; ')}`);
    else plan.patch = { file: patchFile, files: verdict.files };
  }

  const manualManifest = path.join(outRoot, 'manual', 'artifact-manifest.json');
  const manualValid = fs.existsSync(manualManifest) && readJson(manualManifest).validation?.passed === true;
  if (manualValid) {
    for (const [stage, name] of REPORT_FILES) {
      const source = path.join(outRoot, stage, name);
      if (fs.existsSync(source)) plan.reports.push({ source, target: `${reportDir}/${stage}-${name}` });
    }
  } else {
    plan.reasons.push('manual artifacts were not validated; reports are not committed');
  }
  plan.meaningful = Boolean(plan.patch) || plan.reports.length > 0;
  return plan;
}

function defaultExec(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024, ...options });
}

/** Executes the plan. `exec` is injectable so tests can assert every command without side effects. */
function executePublish({ plan, issueNumber, runId, repository, baseBranch, title, bodyFile, commentFile, exec = defaultExec, repoRoot = REPO_ROOT, writablePaths, reportRoot = 'docs/ai-qa/runs', dryRun = false }) {
  const result = { prUrl: null, branch: null, commentUrl: null, actions: [] };
  const run = (file, args, options) => {
    result.actions.push(`${file} ${args.join(' ')}`.slice(0, 200));
    return dryRun ? '' : exec(file, args, options);
  };

  if (plan.meaningful) {
    run('git', ['config', 'user.name', 'github-actions[bot]']);
    run('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
    run('git', ['checkout', '-b', plan.branch]);
    if (plan.patch) {
      run('git', ['apply', '--check', plan.patch.file]);
      run('git', ['apply', plan.patch.file]);
    }
    for (const report of plan.reports) {
      if (!dryRun) {
        fs.mkdirSync(path.join(repoRoot, path.dirname(report.target)), { recursive: true });
        fs.copyFileSync(report.source, path.join(repoRoot, report.target));
      }
    }
    run('git', ['add', '--', ...writablePaths, reportRoot]);
    const staged = dryRun ? 'dry-run' : run('git', ['diff', '--cached', '--name-only']).trim();
    if (staged) {
      run('git', ['commit', '-m', `test(ai-qa): issue #${issueNumber} run ${runId} (AI-generated, review required)`]);
      run('git', ['push', 'origin', `HEAD:refs/heads/${plan.branch}`]);
      const out = run('gh', ['pr', 'create', '--draft', '--base', baseBranch, '--head', plan.branch, '--title', title, '--body-file', bodyFile, '--repo', repository]);
      result.prUrl = String(out).trim().split('\n').pop() || null;
      result.branch = plan.branch;
    }
  }
  if (commentFile) result.commentFile = commentFile;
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

module.exports = { planPublish, executePublish, upsertComment, REPORT_FILES };
