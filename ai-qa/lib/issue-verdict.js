'use strict';

const { redactText } = require('./sanitize');
const { STATUS, GUIDANCE, oneLine } = require('./validation-status');

/**
 * The single, honest answer to "was this issue accepted for testing?". It is computed once, at the end of job 1,
 * from the outputs of the authorisation, de-duplication, fetch and parse steps, and then shown everywhere
 * (log, job summary, annotation, validation artifact, issue comment).
 */

const ICON = { ACCEPTED: '✅', DUPLICATE: '⏭️', UNAUTHORIZED: '🚫', UNSUPPORTED_MODULE: '⛔', INVALID_REQUIREMENTS: '⛔', MISSING_REQUIREMENT_DOCUMENT: '⛔', BLOCKED_CONFIGURATION: '🟡' };
const MAX_FINDINGS = 20;
const safe = (value, max = 300) => oneLine(redactText(String(value ?? '')), max);

/**
 * @param {object} input
 * @param {string} [input.authorized]   'true' | 'false' | '' (steps.authz.outputs.authorized)
 * @param {string} [input.authReason]
 * @param {string} [input.duplicate]    'true' | 'false' | '' (steps.dedupe.outputs.duplicate)
 * @param {string} [input.fetchOk]      'true' | 'false' | '' (steps.fetch.outputs.ok)
 * @param {string} [input.fetchReason]
 * @param {object|null} [input.issueContext] parsed issue-context.json (absent when the parser did not run)
 */
function buildVerdict({ issueNumber, trigger = '', authorized, authReason, duplicate, fetchOk, fetchReason, issueContext = null } = {}) {
  const base = { schemaVersion: '1.0.0', issueNumber: Number(issueNumber) || null, trigger: safe(trigger, 40), module: '', findings: [], warnings: [] };
  const done = (status, reason, extra = {}) => ({
    ...base, ...extra, status, accepted: status === STATUS.ACCEPTED, reason: safe(reason), guidance: GUIDANCE[status],
    // UNAUTHORIZED and DUPLICATE never produce an issue comment (the first would let anyone make the bot write on an
    // issue; the second would double-post). They are reported in the run log, job summary, annotation and artifact.
    commentPublished: ![STATUS.UNAUTHORIZED, STATUS.DUPLICATE].includes(status)
  });

  if (authorized !== 'true') return done(STATUS.UNAUTHORIZED, authReason || 'the triggering user could not be authorised');
  if (duplicate === 'true') return done(STATUS.DUPLICATE, 'another run for this issue was already started');
  if (fetchOk !== 'true') return done(STATUS.BLOCKED_CONFIGURATION, fetchReason || 'the issue could not be fetched');
  if (!issueContext || !issueContext.validation) return done(STATUS.BLOCKED_CONFIGURATION, 'the issue parser did not produce a verdict');

  const v = issueContext.validation;
  const status = v.valid ? STATUS.ACCEPTED : (v.status && v.status !== STATUS.ACCEPTED ? v.status : STATUS.INVALID_REQUIREMENTS);
  const findings = (v.findings && v.findings.length ? v.findings : (v.errors || []).map((message) => ({ code: status, message }))).slice(0, MAX_FINDINGS);
  const reason = status === STATUS.ACCEPTED ? 'the issue passed all validation checks' : (findings[0] ? findings[0].message : 'validation failed');
  return done(status, reason, {
    module: safe(issueContext.meta && issueContext.meta.targetModule, 60),
    findings: findings.map((f) => ({ code: f.code, message: safe(f.message) })),
    warnings: (v.warnings || []).slice(0, 10).map((w) => safe(w)),
    requirementSources: issueContext.requirementSources || null,
    moduleAutomation: issueContext.moduleAutomation ? { status: issueContext.moduleAutomation.status, missing: issueContext.moduleAutomation.missing } : null
  });
}

/** Markdown for the job summary (and the head of the issue comment). Everything in it is already sanitised. */
function renderVerdictMarkdown(verdict) {
  const lines = [`### ${ICON[verdict.status] || '❔'} Issue validation: ${verdict.status}`, ''];
  lines.push('| | |', '|---|---|');
  lines.push(`| Issue | #${verdict.issueNumber ?? '?'} |`);
  if (verdict.module) lines.push(`| Module | ${verdict.module} |`);
  if (verdict.trigger) lines.push(`| Trigger | ${verdict.trigger} |`);
  lines.push(`| Testing started | ${verdict.accepted ? 'yes - the following jobs run' : '**no - this run did not test anything**'} |`);
  lines.push(`| Reason | ${verdict.reason.replace(/\|/g, '\\|')} |`, '');
  if (!verdict.accepted && verdict.findings.length > 0) lines.push('**Findings**', '', ...verdict.findings.map((f) => `- \`${f.code}\` ${f.message.replace(/\|/g, '\\|')}`), '');
  if (verdict.requirementSources) {
    const s = verdict.requirementSources;
    lines.push(`Requirement sources: ${s.inlineAcceptanceCriteria} inline acceptance criteria, inline application flows ${s.inlineApplicationFlows ? 'provided' : 'not provided'}, ${s.documentReferences} repository document(s).`, '');
  }
  if (verdict.moduleAutomation) {
    lines.push(`Existing automation for this module: **${verdict.moduleAutomation.status}**${verdict.moduleAutomation.missing.length ? ` (to be created if needed: ${verdict.moduleAutomation.missing.join(', ')})` : ''}.`, '');
  }
  if (verdict.warnings.length > 0) lines.push('**Warnings**', '', ...verdict.warnings.map((w) => `- ${w}`), '');
  lines.push(`**Next step:** ${verdict.guidance}`, '');
  if (!verdict.commentPublished) lines.push('_No issue comment is posted for this status by design; this summary and the `ai-qa-issue-validation` artifact are the record._', '');
  return lines.join('\n');
}

/**
 * Re-validates a verdict that was read back from an artifact (the publish job does this): unknown statuses are rejected
 * and every string is sanitised again, so a tampered artifact cannot inject Markdown, links or workflow commands.
 */
function sanitizeVerdict(raw) {
  if (!raw || typeof raw !== 'object' || !Object.values(STATUS).includes(raw.status)) return null;
  const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
  const sources = raw.requirementSources && typeof raw.requirementSources === 'object' ? raw.requirementSources : null;
  const automation = raw.moduleAutomation && typeof raw.moduleAutomation === 'object' ? raw.moduleAutomation : null;
  return {
    schemaVersion: '1.0.0',
    issueNumber: Number.isInteger(raw.issueNumber) ? raw.issueNumber : null,
    trigger: safe(raw.trigger, 40),
    module: safe(raw.module, 60),
    status: raw.status,
    accepted: raw.status === STATUS.ACCEPTED,
    reason: safe(raw.reason),
    guidance: GUIDANCE[raw.status],
    commentPublished: ![STATUS.UNAUTHORIZED, STATUS.DUPLICATE].includes(raw.status),
    findings: list(raw.findings, MAX_FINDINGS).map((f) => ({ code: Object.values(STATUS).includes(f && f.code) ? f.code : STATUS.INVALID_REQUIREMENTS, message: safe(f && f.message) })),
    warnings: list(raw.warnings, 10).map((w) => safe(w)),
    requirementSources: sources ? {
      inlineAcceptanceCriteria: Number(sources.inlineAcceptanceCriteria) || 0,
      inlineApplicationFlows: Boolean(sources.inlineApplicationFlows),
      documentReferences: Number(sources.documentReferences) || 0
    } : null,
    moduleAutomation: automation ? { status: safe(automation.status, 20), missing: list(automation.missing, 20).map((m) => safe(m, 120)) } : null
  };
}

module.exports = { buildVerdict, renderVerdictMarkdown, sanitizeVerdict, ICON };
