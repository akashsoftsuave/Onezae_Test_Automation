'use strict';

const { redactText } = require('./sanitize');

/**
 * Classifies the structured findings of an independent review so the correction loop only ever hands the automation
 * correction agent what it can legitimately fix, and never retries what it must not.
 *
 *   FIXABLE                 a NEW automation-quality defect in an automation source file (features/, pages/, step_definitions/, utils/)
 *   APPLICATION_DEFECT      the application violates a requirement; the assertion stays, the finding is reported
 *   SECURITY                a prohibited security violation: never auto-corrected, never retried, blocks delivery
 *   NOT_AUTOMATION_FIXABLE  process/artifact/report findings, or a file outside the automation source (reports, framework, workflows)
 *   PRE_EXISTING            reported, never blocks and is never "fixed" by a correction
 *
 * Module-agnostic: nothing here knows a module, a page or a requirement.
 */

const clip = (value, n) => redactText(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, n);
const normalise = (file) => String(file || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

function isAutomationSource(file, writablePaths) {
  const f = normalise(file);
  return Boolean(f) && !f.includes('..') && !/^[A-Za-z]:|^\//.test(f) && writablePaths.some((prefix) => f.startsWith(prefix)) && !f.endsWith('.gitkeep');
}

function dispositionOf(finding, writablePaths) {
  if (finding.kind === 'SECURITY' && !finding.preExisting) return 'SECURITY';
  if (finding.preExisting) return 'PRE_EXISTING';
  if (finding.kind === 'APPLICATION_DEFECT') return 'APPLICATION_DEFECT';
  if (finding.kind === 'AUTOMATION_QUALITY' && isAutomationSource(finding.file, writablePaths)) return 'FIXABLE';
  return 'NOT_AUTOMATION_FIXABLE';
}

/**
 * @param {object} review a validated review-result.json
 * @returns {{ findings: object[], fixable: object[], security: object[], correctable: boolean, reason: string }}
 */
function classifyReview(review, { writablePaths = ['features/', 'pages/', 'step_definitions/', 'utils/'], round = 0 } = {}) {
  const findings = (review && Array.isArray(review.findings) ? review.findings : []).map((f, i) => ({
    id: `RF-${round}-${i + 1}`,
    severity: f.severity,
    kind: f.kind,
    file: normalise(f.file).slice(0, 200),
    ...(Number.isInteger(f.line) ? { line: f.line } : {}),
    issue: clip(f.issue, 600),
    impact: clip(f.impact, 300),
    fix: clip(f.fix, 300),
    preExisting: Boolean(f.preExisting),
    disposition: dispositionOf(f, writablePaths)
  }));
  const fixable = findings.filter((f) => f.disposition === 'FIXABLE');
  const security = findings.filter((f) => f.disposition === 'SECURITY');
  let reason = 'CORRECTABLE';
  if (!review) reason = 'NO_REVIEW';
  else if (review.status === 'APPROVED') reason = 'REVIEW_APPROVED';
  else if (review.status === 'BLOCKED') reason = 'REVIEW_BLOCKED';
  else if (security.length > 0) reason = 'SECURITY_FINDING';
  else if (fixable.length === 0) reason = 'NO_FIXABLE_FINDING';
  return { findings, fixable, security, correctable: reason === 'CORRECTABLE', reason };
}

/** The compact, schema-shaped form stored in review-loop-summary.json. */
function summarizeFindings(findings) {
  return findings.slice(0, 60).map((f) => ({
    id: f.id, severity: f.severity, kind: f.kind, file: f.file, ...(f.line ? { line: f.line } : {}),
    issue: f.issue.slice(0, 600), preExisting: f.preExisting, disposition: f.disposition
  }));
}

/** Findings that still block delivery after a review: everything that is not informational. */
function unresolvedFindings(findings) {
  return findings.filter((f) => !['APPLICATION_DEFECT', 'PRE_EXISTING'].includes(f.disposition));
}

module.exports = { classifyReview, summarizeFindings, unresolvedFindings, isAutomationSource };
