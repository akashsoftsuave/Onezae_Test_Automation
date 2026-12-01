'use strict';

const { redactText } = require('./sanitize');

/**
 * Markdown for the review-driven correction loop and for the delivery status. Pure rendering: every value comes from validated,
 * length-capped artifacts and is sanitised again here (the data originates from agents that processed untrusted content).
 */

const clip = (value, n = 300) => redactText(String(value ?? '')).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, n);
const code = (value, n) => `\`${clip(value, n)}\``;

/** Every attempt, what was corrected, the evidence and what is still open. */
function renderReviewLoop(loop) {
  if (!loop || !Array.isArray(loop.attempts)) return [];
  const out = [
    '### Review-driven correction',
    '',
    `Outcome: **${clip(loop.finalOutcome, 30)}** · final review verdict **${clip(loop.finalVerdict, 30)}** · correction attempts ${Number(loop.attemptsUsed) || 0}/${Number(loop.maxAttempts) || 0} · cost ${Number(loop.spentUsd) || 0} of ${Number(loop.budgetUsd) || 0} USD`,
    '',
    clip(loop.stopReason, 300),
    ''
  ];
  const initial = (loop.initialReview && loop.initialReview.findings) || [];
  if (initial.length > 0) {
    out.push('Original review findings (preserved):');
    for (const f of initial.slice(0, 12)) out.push(`- ${code(f.id, 20)} [${clip(f.severity, 10)}] ${clip(f.file, 80)}${f.line ? `:${f.line}` : ''} — ${clip(f.issue, 200)} (${clip(f.disposition, 30)})`);
    out.push('');
  }
  if (loop.attempts.length > 0) {
    out.push('| Attempt | Outcome | Corrected files | Patch sha256 | Re-execution | Integrity | Review |', '|---|---|---|---|---|---|---|');
    for (const a of loop.attempts.slice(0, 10)) {
      const files = (a.correctedFiles || []).slice(0, 6).map((p) => code(p, 80)).join(', ') || '—';
      const execution = a.execution ? `${clip(a.execution.finalStatus, 12)} (${Number(a.execution.passed) || 0}/${Number(a.execution.scenarios) || 0})` : '—';
      out.push(`| ${Number(a.attempt) || 0} | ${clip(a.outcome, 30)} | ${files} | ${a.patchSha256 ? code(String(a.patchSha256).slice(0, 12), 12) : '—'} | ${execution} | ${clip(a.integrity, 10)} | ${clip(a.reviewVerdict, 20)} |`);
    }
    out.push('');
    for (const a of loop.attempts.slice(0, 10)) for (const note of (a.notes || []).slice(0, 4)) out.push(`- attempt ${Number(a.attempt) || 0}: ${clip(note, 240)}`);
    out.push('');
  }
  const open = Array.isArray(loop.unresolvedFindings) ? loop.unresolvedFindings : [];
  if (loop.finalOutcome !== 'APPROVED' && open.length > 0) {
    out.push('**Unresolved findings (no pull request was created):**');
    for (const f of open.slice(0, 15)) out.push(`- [${clip(f.severity, 10)}] ${clip(f.file, 80)}${f.line ? `:${f.line}` : ''} — ${clip(f.issue, 240)}`);
    out.push('');
  }
  return out;
}

/** Job completion is NOT delivery: say plainly whether the automation was delivered as a draft pull request. */
function renderDelivery({ decision, prUrl, branch, baseBranch }) {
  if (prUrl) {
    const where = [branch ? `branch ${code(branch, 80)}` : '', baseBranch ? `target ${code(baseBranch, 80)}` : ''].filter(Boolean).join(', ');
    return ['### Delivery', '', `✅ **DELIVERED** — draft pull request ${prUrl}${where ? ` (${where})` : ''}. Human review is required before merging.`, ''];
  }
  if (decision && decision.prStatus === 'NOT_REQUIRED') {
    return ['### Delivery', '', 'ℹ️ **NOT DELIVERED — not required.** Existing automation already covers the requirements; nothing needed to be delivered.', ''];
  }
  const reason = decision ? ` (${code(decision.primaryReason.code, 60)})` : '';
  return ['### Delivery', '', `⛔ **NOT DELIVERED**${reason}. The workflow jobs may all show success, but no automation was delivered. Job completion is not delivery; see the quality gates above.`, ''];
}

module.exports = { renderReviewLoop, renderDelivery };
