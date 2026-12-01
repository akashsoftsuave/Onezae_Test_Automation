#!/usr/bin/env node
'use strict';

/**
 * Parses the (untrusted) issue body into a validated issue-context.json.
 * The body is read from a FILE written by `gh api`, never from a shell-interpolated string.
 *
 *   node ai-qa/scripts/parse-issue.js --body-file <f> --number <n> --author <login> --title-file <f>
 *        --repository <owner/name> --run-id <id> --sha <sha> [--out-dir ai-qa-out/issue]
 *
 * Exit code 0 even when the issue is invalid (the verdict is in the JSON and in $GITHUB_OUTPUT);
 * exit code 2 only for usage errors.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, REPO_ROOT, writeJson, ensureDir } = require('../lib/util');
const { buildIssueContext, loadConfig, resolveReferences, applyResolution } = require('../lib/issue');
const { oneLine } = require('../lib/validation-status');
const { execFileSync } = require('node:child_process');

function fetchGithub(ref) {
  // Same-repository references only (classifyReference guarantees it). `gh` receives argv, not a shell string.
  const repo = ref.repository;
  if (ref.kind === 'github-issue' && ref.commentId) {
    const comment = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/issues/comments/${ref.commentId}`], { encoding: 'utf8' }));
    return comment.body;
  }
  if (ref.kind === 'github-issue') {
    const issue = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/issues/${ref.number}`], { encoding: 'utf8' }));
    return `${issue.title}\n\n${issue.body || ''}`;
  }
  const content = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/contents/${encodeURI(ref.path)}?ref=${encodeURIComponent(ref.ref)}`], { encoding: 'utf8' }));
  return Buffer.from(content.content || '', 'base64').toString('utf8');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), { booleans: ['skip-github', 'no-fetch'] });
    for (const required of ['body-file', 'number', 'author', 'repository', 'run-id', 'sha']) if (!args[required]) throw new Error(`--${required} is required`);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const root = REPO_ROOT;
  const { config, limits } = loadConfig(root);
  const body = fs.readFileSync(args['body-file'], 'utf8');
  const title = args['title-file'] ? fs.readFileSync(args['title-file'], 'utf8') : '';
  const context = buildIssueContext({
    body, title, number: Number(args.number), author: args.author, repository: args.repository,
    runId: args['run-id'], commitSha: args.sha, config, limits, repoRoot: root
  });

  const outDir = path.resolve(root, args['out-dir'] || 'ai-qa-out/issue');
  ensureDir(outDir);
  // References are resolved only for an otherwise-acceptable issue; a missing document then becomes a MISSING_REQUIREMENT_DOCUMENT finding.
  if (context.validation.valid && !args['no-fetch']) {
    const resolved = resolveReferences({
      references: context.references, repoRoot: root, outDir: path.join(outDir, 'references'),
      maxChars: limits.maxReferenceChars,
      fetchGithub: args['skip-github'] ? undefined : fetchGithub
    });
    applyResolution(context, resolved);
  }
  writeJson(path.join(outDir, 'issue-context.json'), context);

  // Issue-derived text is untrusted: one line each, so it can never start a workflow command.
  console.log(`Issue #${args.number}: ${context.validation.valid ? 'VALID' : 'INVALID'} (${context.validation.status})`);
  for (const e of context.validation.errors) console.log(`  error: ${oneLine(e, 400)}`);
  for (const w of context.validation.warnings) console.log(`  warning: ${oneLine(w, 400)}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `valid=${context.validation.valid}\nstatus=${context.validation.status}\nmodule=${context.meta.targetModule.replace(/[^A-Za-z0-9_-]/g, '')}\n`);
  }
}

main();
