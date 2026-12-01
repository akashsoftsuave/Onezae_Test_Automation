'use strict';

/**
 * One classification of a failed Claude session, shared by the publishing decision and the review-correction loop.
 * Dependency-free (the publish job installs no npm packages).
 *
 *   CLAUDE_AUTH_FAILED   credentials missing or rejected  -> never retried
 *   CLAUDE_USAGE_LIMIT   quota / rate / budget limit      -> never retried
 *   null                 anything else (a retry may help)
 */

const USAGE_LIMIT = /usage limit|rate.?limit|quota|credit balance|too many requests|\b429\b|overloaded|budget|max[ _-]?turns/i;
const AUTH_FAILURE = /authenticat|invalid (x-)?api[ _-]?key|unauthori[sz]ed|\b401\b|\b403\b|oauth|not logged in|credentials? (are|is) not configured|PENDING_CONFIGURATION/i;

function classifyClaudeFailure(result) {
  const r = result || {};
  if (r.status === 'PENDING_CONFIGURATION') return 'CLAUDE_AUTH_FAILED';
  const text = [r.status, r.reason, r.resultText, r.stderr].filter(Boolean).join(' ');
  if (AUTH_FAILURE.test(text)) return 'CLAUDE_AUTH_FAILED';
  if (USAGE_LIMIT.test(text)) return 'CLAUDE_USAGE_LIMIT';
  return null;
}

module.exports = { USAGE_LIMIT, AUTH_FAILURE, classifyClaudeFailure };
