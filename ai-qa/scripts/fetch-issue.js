#!/usr/bin/env node
'use strict';

/**
 * Fetches the issue through the GitHub API into FILES (body.txt / title.txt). Nothing from the
 * issue is ever placed on a command line or in a shell variable.
 *   env: AI_QA_ISSUE_NUMBER, AI_QA_REPOSITORY, AI_QA_REQUIRE_LABEL (optional), GH_TOKEN
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { REPO_ROOT } = require('../lib/util');

const number = process.env.AI_QA_ISSUE_NUMBER;
const repository = process.env.AI_QA_REPOSITORY;
const requireLabel = process.env.AI_QA_REQUIRE_LABEL;
const fail = (message) => {
  console.log(`ERROR ${message}`);
  // `message` is always one of the fixed sentences below, never issue content.
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=false\nreason=${message}\n`);
  process.exit(1);
};

if (!/^[1-9][0-9]{0,8}$/.test(number || '')) fail('invalid issue number');
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository || '')) fail('invalid repository');

const issue = JSON.parse(execFileSync('gh', ['api', `repos/${repository}/issues/${number}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
if (issue.pull_request) fail('the target is a pull request, not an issue');
if (issue.state !== 'open') fail('the issue is not open');
if (requireLabel && !(issue.labels || []).some((l) => l.name === requireLabel)) fail(`the issue does not carry the "${requireLabel}" label`);

const dir = path.join(REPO_ROOT, 'ai-qa-out', 'issue-raw');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'body.txt'), issue.body || '', 'utf8');
fs.writeFileSync(path.join(dir, 'title.txt'), issue.title || '', 'utf8');
const author = (issue.user && issue.user.login) || '';
if (!/^[A-Za-z0-9-]+(\[bot\])?$/.test(author)) fail('unexpected issue author login');
console.log(`issue #${number} fetched (${(issue.body || '').length} characters)`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `ok=true\nauthor=${author}\n`);
