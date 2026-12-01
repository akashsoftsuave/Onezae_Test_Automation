'use strict';

const { redactText } = require('./sanitize');

/**
 * Deterministic first-pass classification of Cucumber failures. It deliberately errs on the side
 * of NOT calling something an automation defect without evidence, because a failing test that
 * exposes a real application defect must never be "fixed" by weakening the test.
 * The independent review agent audits these classifications.
 */

const CLASSES = [
  'APPLICATION_DEFECT', 'AUTOMATION_CODE_DEFECT', 'ENVIRONMENT_ISSUE', 'TEST_DATA_ISSUE',
  'AUTHENTICATION_ISSUE', 'REQUIREMENT_AMBIGUITY', 'INFRASTRUCTURE_ISSUE', 'FIXTURE_UNAVAILABLE'
];

const RULES = [
  // Thrown by support/syntheticData.js from the Before hook. Not an application or automation defect: the approved synthetic
  // fixture the scenario needs is not provisioned, so the scenario is BLOCKED. Must stay first (other rules match "configured").
  { re: /SYNTHETIC_FIXTURE_UNAVAILABLE/,
    cls: 'FIXTURE_UNAVAILABLE', confidence: 'high', why: 'an approved synthetic test-data fixture required by the scenario is not provisioned; the scenario is BLOCKED, not failed, and no substitute data is used' },
  // support/testRecords.js (test-data lifecycle). A record that cannot safely be created, or an operation the issue did not
  // authorise, BLOCKS the scenario: nothing was verified, nothing was changed and no existing record is used instead.
  { re: /TEST_RECORD_BLOCKED|TEST_OPERATION_NOT_AUTHORIZED/,
    cls: 'FIXTURE_UNAVAILABLE', confidence: 'high', why: 'the scenario needs a synthetic record that cannot safely be created, or an operation the issue did not authorise; it is BLOCKED and no existing record is used' },
  // The automation tried to modify/delete a record it did not create: a genuine automation defect (never "fixed" by touching real data).
  { re: /TEST_RECORD_NOT_OWNED/,
    cls: 'AUTOMATION_CODE_DEFECT', confidence: 'high', why: 'the automation attempted to modify or delete a record it did not create in this scenario; it must act only on its own synthetic records' },
  // Cleanup of the scenario's synthetic records did not complete or could not be verified: reported, with the leftovers named.
  { re: /TEST_DATA_CLEANUP_FAILED/,
    cls: 'TEST_DATA_ISSUE', confidence: 'high', why: 'synthetic records created by the scenario could not be cleaned up or verified removed; they need manual removal' },
  { re: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TUNNEL|ERR_NETWORK|net::ERR_|getaddrinfo|socket hang up|Executable doesn't exist|browserType\.launch|Target page, context or browser has been closed/i,
    cls: 'INFRASTRUCTURE_ISSUE', confidence: 'high', why: 'network/DNS/browser-launch error unrelated to the scenario logic' },
  { re: /\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out|developer tunnel/i,
    cls: 'ENVIRONMENT_ISSUE', confidence: 'medium', why: 'upstream/tunnel error response from the QA environment' },
  { re: /must be configured|must be set|BASE_URL must|Configure QA_|is not configured|ADMIN_LANDING_PATH must/i,
    cls: 'TEST_DATA_ISSUE', confidence: 'high', why: 'required test configuration/data is missing or invalid' },
  { re: /\b40[13]\b|Unauthori[sz]ed|authentication failed|access token|session expired/i,
    cls: 'AUTHENTICATION_ISSUE', confidence: 'medium', why: 'authentication/authorisation failure signal' },
  { re: /Undefined\. Implement with the following snippet|Multiple step definitions match|TypeError|ReferenceError|SyntaxError|is not a function|is not defined|Cannot find module|strict mode violation|Cannot read properties of (?:undefined|null)/i,
    cls: 'AUTOMATION_CODE_DEFECT', confidence: 'high', why: 'step binding, syntax, runtime or locator-resolution error in the automation code' }
];

function classifyFailure({ message, step = '', manualStatus, clarificationRequired = false }) {
  const text = String(message || '');
  for (const rule of RULES) {
    if (rule.re.test(text)) return { classification: rule.cls, confidence: rule.confidence, rationale: rule.why };
  }

  const isAssertion = /AssertionError|expected|Expected/.test(text);
  const isNavigationTimeout = /waitForURL/.test(text);
  const isWaitTimeout = !isNavigationTimeout && /TimeoutError|Timeout d+ms exceeded|waitFor|waiting for/i.test(text);
  if (!isAssertion && !isNavigationTimeout && !isWaitTimeout) {
    return { classification: 'ENVIRONMENT_ISSUE', confidence: 'low', rationale: 'unrecognised failure; manual triage required' };
  }

  // The scenario expected an observable business state that did not occur (assertion failure, or a bounded
  // wait for expected feedback/navigation that timed out). Whether that is the APPLICATION's fault is decided
  // by the independent manual execution of the same requirement, never by the shape of the error.
  if (clarificationRequired) return { classification: 'REQUIREMENT_AMBIGUITY', confidence: 'medium', rationale: 'expectation failed on a requirement flagged clarificationRequired' };
  if (manualStatus === 'FAIL') return { classification: 'APPLICATION_DEFECT', confidence: 'high', rationale: 'expected state not reached; corroborated by an independent manual FAIL for the same requirement' };
  if (manualStatus === 'PASS') {
    if (isNavigationTimeout) return { classification: 'AUTHENTICATION_ISSUE', confidence: 'medium', rationale: 'post-login navigation timed out although manual login succeeded; check automation credentials/session configuration' };
    return {
      classification: 'AUTOMATION_CODE_DEFECT',
      confidence: isAssertion ? 'low' : 'medium',
      rationale: 'expected state not reached although manual execution passed; verify the locator/wait/assertion before changing anything (never weaken it)'
    };
  }
  if (isAssertion) return { classification: 'APPLICATION_DEFECT', confidence: 'low', rationale: 'assertion failure with no manual corroboration; assertions must not be weakened' };
  if (isNavigationTimeout && /authenticate|log ?in|credentials/i.test(step)) return { classification: 'AUTHENTICATION_ISSUE', confidence: 'medium', rationale: 'timed out waiting for the post-login page; credentials or session configuration may be at fault' };
  return { classification: 'ENVIRONMENT_ISSUE', confidence: 'low', rationale: 'timeout without manual corroboration' };
}

/** Condense a Cucumber JSON report into totals + failing scenarios. */
function summarizeCucumberReport(report, { tagIndex = {}, secretValues = [] } = {}) {
  const totals = { scenarios: 0, passed: 0, failed: 0, undefined: 0, skipped: 0 }; // `blocked` is added only when a fixture was unavailable
  const failures = [];
  // Scenarios that carry no proof: zero steps, or no step actually passed (all skipped/pending). They can never make a run PASSED.
  let unproven = 0;
  for (const feature of report || []) {
    for (const scenario of feature.elements || []) {
      if (scenario.type && scenario.type !== 'scenario') continue;
      totals.scenarios += 1;
      const steps = (scenario.steps || []).filter((s) => !s.hidden);
      // A failing Before/After hook is a HIDDEN step in Cucumber's JSON, and the visible steps are then merely 'skipped':
      // look at every step, or the failure is invisible.
      const failedStep = (scenario.steps || []).find((s) => s.result && ['failed', 'undefined', 'ambiguous'].includes(s.result.status));
      if (!failedStep) {
        if (!steps.some((s) => s.result && s.result.status === 'passed')) unproven += 1;
        if (steps.length && steps.every((s) => s.result && s.result.status === 'skipped')) totals.skipped += 1;
        else totals.passed += 1;
        continue;
      }
      const tags = (scenario.tags || []).map((t) => t.name);
      const raw = failedStep.result.error_message || (failedStep.result.status === 'undefined'
        ? `Undefined. Implement with the following snippet: no step definition matches "${failedStep.name}"`
        : failedStep.result.status === 'ambiguous' ? `Multiple step definitions match "${failedStep.name}"` : `Step is ${failedStep.result.status}`);
      const context = tags.map((t) => tagIndex[t]).find(Boolean) || {};
      failures.push({
        scenario: String(scenario.name || '').slice(0, 300),
        tags,
        step: `${failedStep.keyword || ''}${failedStep.name || ''}`.trim().slice(0, 300) || 'hook',
        message: redactText(String(raw).split('\n').slice(0, 8).join('\n'), { secretValues }).slice(0, 1500),
        ...classifyFailure({ message: raw, step: failedStep.name, manualStatus: context.manualStatus, clarificationRequired: context.clarificationRequired })
      });
      const recorded = failures[failures.length - 1];
      if (recorded.classification === 'FIXTURE_UNAVAILABLE') totals.blocked = (totals.blocked || 0) + 1;
      else if (failedStep.result.status === 'undefined') totals.undefined += 1;
      else totals.failed += 1;
    }
  }
  return { totals, failures, unproven };
}

/** Build a tag -> manual context index from the automation coverage and manual artifacts. */
function buildTagIndex({ automationResult, manualResults, requirements }) {
  const status = new Map((manualResults?.executions || []).map((e) => [e.testCaseId, e.status]));
  const clarification = new Set((requirements?.requirements || []).filter((r) => r.clarificationRequired).map((r) => r.id));
  const index = {};
  for (const entry of automationResult?.coverage || []) {
    for (const tag of entry.tags) {
      index[tag] = {
        testCaseId: entry.testCaseId,
        manualStatus: status.get(entry.testCaseId),
        clarificationRequired: entry.requirementIds.some((id) => clarification.has(id))
      };
    }
  }
  return index;
}

module.exports = { CLASSES, classifyFailure, summarizeCucumberReport, buildTagIndex };
