#!/usr/bin/env node
'use strict';

/**
 * env: AI_QA_ISSUE_NUMBER, AI_QA_REPOSITORY, AI_QA_RUN_ID, AI_QA_WORKFLOW_FILE, GH_TOKEN
 * Outputs: duplicate=true|false. Any API problem fails OPEN to "not a duplicate" would risk double work, so it
 * fails CLOSED the other way only for the listing error: the run proceeds (concurrency still serialises it).
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { isDuplicate } = require('../lib/dedupe');

const issue = process.env.AI_QA_ISSUE_NUMBER;
const repo = process.env.AI_QA_REPOSITORY;
const runId = process.env.AI_QA_RUN_ID;
const workflow = process.env.AI_QA_WORKFLOW_FILE || 'ai-qa-workflow.yml';
let duplicate = false;
try {
  if (/^[1-9][0-9]{0,8}$/.test(issue || '') && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo || '') && /^[0-9]+$/.test(runId || '')) {
    const current = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/actions/runs/${runId}`], { encoding: 'utf8' }));
    const listing = execFileSync('gh', ['api', `repos/${repo}/actions/workflows/${workflow}/runs?event=issues&per_page=30`, '--jq', '.workflow_runs[] | {id, status, conclusion, created_at, display_title}'], { encoding: 'utf8' });
    const runs = listing.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    duplicate = isDuplicate({ runs, currentRunId: runId, currentCreatedAt: current.created_at, issueNumber: issue });
  }
} catch (error) {
  console.log(`dedupe check unavailable (${String(error.message).slice(0, 80)}); continuing, concurrency still serialises runs`);
}
console.log(duplicate ? `Another run for issue #${issue} was already started: skipping this duplicate trigger.` : 'No duplicate run found.');
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `duplicate=${duplicate}\n`);
