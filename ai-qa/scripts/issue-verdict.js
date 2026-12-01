#!/usr/bin/env node
'use strict';

/**
 * Final step of job 1 (always runs). Combines the authorisation, de-duplication, fetch and parse outcomes into ONE
 * verdict and publishes it to the run log, the job summary, a GitHub annotation, the validation artifact and the
 * job outputs (`status`, `accepted`). It never fails the job: a rejected issue is a normal outcome, but it is made
 * impossible to mistake for an accepted one.
 *
 * env: AI_QA_ISSUE_NUMBER, AI_QA_TRIGGER, AI_QA_AUTHORIZED, AI_QA_AUTH_REASON, AI_QA_DUPLICATE,
 *      AI_QA_FETCH_OK, AI_QA_FETCH_REASON, AI_QA_ISSUE_CONTEXT (default ai-qa-out/issue/issue-context.json),
 *      AI_QA_VALIDATION_OUT (default ai-qa-out/validation)
 */

const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT, readJson, writeJson, ensureDir } = require('../lib/util');
const { buildVerdict, renderVerdictMarkdown } = require('../lib/issue-verdict');
const { STATUS, oneLine } = require('../lib/validation-status');
const { appendStepSummary, annotate } = require('../lib/status');

function main() {
  const env = process.env;
  const contextFile = path.resolve(REPO_ROOT, env.AI_QA_ISSUE_CONTEXT || 'ai-qa-out/issue/issue-context.json');
  let issueContext = null;
  if (fs.existsSync(contextFile)) {
    try {
      issueContext = readJson(contextFile);
    } catch {
      issueContext = null;
    }
  }
  const verdict = buildVerdict({
    issueNumber: env.AI_QA_ISSUE_NUMBER, trigger: env.AI_QA_TRIGGER,
    authorized: env.AI_QA_AUTHORIZED, authReason: env.AI_QA_AUTH_REASON,
    duplicate: env.AI_QA_DUPLICATE, fetchOk: env.AI_QA_FETCH_OK, fetchReason: env.AI_QA_FETCH_REASON,
    issueContext
  });

  const outDir = path.resolve(REPO_ROOT, env.AI_QA_VALIDATION_OUT || 'ai-qa-out/validation');
  ensureDir(outDir);
  writeJson(path.join(outDir, 'issue-validation.json'), verdict);

  console.log(`ISSUE VALIDATION: ${verdict.status}${verdict.accepted ? ' (testing stages will run)' : ' (NO testing was started)'}`);
  console.log(`  reason: ${verdict.reason}`);
  for (const f of verdict.findings) console.log(`  finding [${f.code}]: ${f.message}`);
  console.log(`  next: ${verdict.guidance}`);

  const level = verdict.status === STATUS.ACCEPTED ? 'notice' : verdict.status === STATUS.DUPLICATE ? 'warning' : 'error';
  annotate(level, `Issue #${verdict.issueNumber ?? '?'} ${verdict.status}: ${oneLine(verdict.reason, 200)}${verdict.accepted ? '' : ' - no testing was started'}`);
  appendStepSummary(renderVerdictMarkdown(verdict));

  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `status=${verdict.status}\naccepted=${verdict.accepted}\n`);
}

try {
  main();
} catch (error) {
  // Never let the reporting step break the job; the parse/authorise steps already failed closed.
  console.log(`issue verdict could not be written: ${oneLine(error.message, 160)}`);
}
