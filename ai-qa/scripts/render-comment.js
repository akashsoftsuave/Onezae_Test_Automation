#!/usr/bin/env node
'use strict';

/** Renders the sticky issue comment from downloaded artifacts + the (trusted) job results JSON. */

const fs = require('node:fs');
const path = require('node:path');
const { renderComment } = require('../lib/comment');
const { parseArgs, REPO_ROOT } = require('../lib/util');

const args = parseArgs(process.argv.slice(2));
const needs = process.env.AI_QA_NEEDS_JSON ? JSON.parse(process.env.AI_QA_NEEDS_JSON) : {};
const body = renderComment({
  issueNumber: Number(args.issue),
  runId: args['run-id'],
  repository: args.repository,
  serverUrl: process.env.GITHUB_SERVER_URL || 'https://github.com',
  needs,
  outRoot: path.resolve(REPO_ROOT, args['out-root'] || 'ai-qa-out'),
  prUrl: args['pr-url'] || undefined,
  branch: args.branch || undefined,
  stopAfter: process.env.AI_QA_STOP_AFTER || undefined
});
fs.writeFileSync(path.resolve(REPO_ROOT, args.out), body, 'utf8');
console.log(`comment rendered (${body.length} chars)`);
