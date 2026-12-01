'use strict';

const fs = require('node:fs');

/**
 * One vocabulary for every place a stage outcome is shown (job summary, issue comment).
 *   PASSED                 the stage ran and its checks succeeded
 *   FAILED                 the stage ran and failed (tooling/runtime error)
 *   BLOCKED                the stage did not run because something before it did not succeed
 *   PENDING_CONFIGURATION  a required credential/setting is missing: nothing was verified
 *   NOT_EXECUTED           intentionally not run (for example `stop_after`) - not a problem
 *   INVALID                the stage ran, but its output failed validation and must not be used
 */
const STATUSES = ['PASSED', 'FAILED', 'BLOCKED', 'PENDING_CONFIGURATION', 'NOT_EXECUTED', 'INVALID'];
const ICON = { PASSED: '✅', FAILED: '❌', BLOCKED: '⛔', PENDING_CONFIGURATION: '🟡', NOT_EXECUTED: '⏭️', INVALID: '🚫' };

// Stage order and the stage each one depends on (mirrors `needs:` in the workflow; used only for labelling).
const STOP_AFTER_STAGES = {
  preflight: ['validate-issue', 'environment-preflight', 'claude-connectivity', 'browser-connectivity'],
  manual: ['validate-issue', 'environment-preflight', 'claude-connectivity', 'browser-connectivity', 'manual-testing-agent', 'validate-manual-artifacts'],
  automation: ['validate-issue', 'environment-preflight', 'claude-connectivity', 'browser-connectivity', 'manual-testing-agent', 'validate-manual-artifacts', 'automation-generation-agent', 'automation-execution'],
  full: null // everything
};
const UPSTREAM = {
  'environment-preflight': ['validate-issue'],
  'claude-connectivity': ['validate-issue'],
  'browser-connectivity': ['environment-preflight', 'claude-connectivity'],
  'manual-testing-agent': ['browser-connectivity', 'claude-connectivity', 'environment-preflight'],
  'validate-manual-artifacts': ['manual-testing-agent'],
  'automation-generation-agent': ['validate-manual-artifacts'],
  'automation-execution': ['automation-generation-agent'],
  'review-agent': ['automation-generation-agent'],
  'review-correction': ['review-agent']
};

/** Was this stage deliberately excluded by the `stop_after` input? */
function excludedByStopAfter(stage, stopAfter) {
  const allowed = STOP_AFTER_STAGES[stopAfter || 'full'];
  if (allowed === undefined) return false; // unknown value: do not guess
  return allowed !== null && !allowed.includes(stage);
}

/**
 * Maps a job's raw `needs.<job>` entry to the shared vocabulary.
 * @param {string} stage job id
 * @param {Record<string, {result?: string, outputs?: Record<string,string>}>} needs
 * @param {{stopAfter?: string}} [opts]
 */
function resolveStatus(stage, needs, { stopAfter } = {}) {
  const job = needs[stage] || {};
  const out = job.outputs || {};
  const result = job.result || 'skipped';
  if (result === 'success') {
    // Job 1 reports its verdict code (UNSUPPORTED_MODULE, INVALID_REQUIREMENTS, ...) in `status`: anything but ACCEPTED means
    // the job ran but the issue was NOT accepted, so it must never be shown as PASSED.
    if (stage === 'validate-issue' && out.status && out.status !== 'ACCEPTED') return 'INVALID';
    if (out.status === 'PENDING_CONFIGURATION') return 'PENDING_CONFIGURATION';
    // Scoped execution whose scenarios need an approved synthetic fixture that is not provisioned: never shown as PASSED.
    if (out.status === 'BLOCKED' || out.status === 'INTEGRITY_FAILED') return 'BLOCKED';
    if (out.status === 'INVALID' || out.valid === 'false') return 'INVALID';
    // Agent steps run with continue-on-error, so a failed session leaves the job green with status=FAILED/TIMEOUT.
    if (out.status === 'FAILED' || out.status === 'TIMEOUT' || out.status === 'FAIL') return 'FAILED';
    return 'PASSED';
  }
  if (result === 'failure') return stage === 'validate-manual-artifacts' || out.status === 'INVALID' ? 'INVALID' : 'FAILED';
  if (result === 'cancelled') return 'NOT_EXECUTED';
  // skipped
  if (excludedByStopAfter(stage, stopAfter)) return 'NOT_EXECUTED';
  const blockedBy = (UPSTREAM[stage] || []).some((up) => ['FAILED', 'INVALID', 'BLOCKED', 'PENDING_CONFIGURATION'].includes(resolveStatus(up, needs, { stopAfter })));
  return blockedBy ? 'BLOCKED' : 'NOT_EXECUTED';
}

/** Appends Markdown to the GitHub job summary. A no-op outside GitHub Actions. */
function appendStepSummary(lines) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return false;
  try {
    fs.appendFileSync(file, `${[].concat(lines).join('\n')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** GitHub annotation (visible on the run page even when the job is green). Messages must already be safe. */
function annotate(level, message) {
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::${level}::${String(message).replace(/[\r\n%]/g, ' ')}`);
}

module.exports = { STATUSES, ICON, resolveStatus, excludedByStopAfter, appendStepSummary, annotate };
