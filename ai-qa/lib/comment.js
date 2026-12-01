'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { redactText } = require('./sanitize');
const { readJson } = require('./util');
const { resolveStatus, ICON } = require('./status');
const { renderVerdictMarkdown, sanitizeVerdict } = require('./issue-verdict');

const MAX_COMMENT_CHARS = 60000;
const JOBS = [
  ['validate-issue', 'Issue validation & authorisation'],
  ['environment-preflight', 'Environment preflight'],
  ['claude-connectivity', 'Claude connectivity'],
  ['browser-connectivity', 'Browser connectivity'],
  ['manual-testing-agent', 'Manual testing agent'],
  ['validate-manual-artifacts', 'Manual artifact validation'],
  ['automation-generation-agent', 'Automation generation agent'],
  ['automation-execution', 'Scoped automation execution'],
  ['review-agent', 'Independent review agent']
];

const clip = (value, n = 300) => redactText(String(value ?? '')).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, n);

function load(file) {
  try {
    return fs.existsSync(file) ? readJson(file) : null;
  } catch {
    return null;
  }
}

/**
 * Renders the sticky issue comment. Every value is sanitised and length-capped because the data
 * originates from agents that processed untrusted content.
 */
function renderComment({ issueNumber, runId, repository, serverUrl = 'https://github.com', needs = {}, outRoot, prUrl, branch, extraBlockers = [], stopAfter }) {
  const runUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;
  const lines = [`<!-- ai-qa-run issue=${issueNumber} -->`, `## 🤖 AI QA workflow — run [${runId}](${runUrl})`, ''];

  // The validation verdict comes first: when the issue was not accepted this is the only thing the requester needs.
  const verdict = sanitizeVerdict(load(path.join(outRoot, 'validation', 'issue-validation.json')));
  if (verdict) lines.push(renderVerdictMarkdown(verdict), '');

  lines.push('### Workflow status', '', '| Stage | Result |', '|---|---|');
  for (const [id, label] of JOBS) {
    const status = resolveStatus(id, needs, { stopAfter });
    lines.push(`| ${label} | ${ICON[status]} ${status} |`);
  }
  lines.push('', '_PASSED · FAILED · BLOCKED (an earlier stage did not succeed) · PENDING_CONFIGURATION (a required setting is missing; nothing was verified) · NOT_EXECUTED (intentionally not run) · INVALID (ran, but its output failed validation and was not used)_', '');

  const blockers = [...extraBlockers];
  for (const [file, label] of [['preflight/environment.json', 'Environment'], ['preflight/browser.json', 'Browser'], ['preflight/claude.json', 'Claude'], ['preflight/claude-browser.json', 'Claude→browser']]) {
    const report = load(path.join(outRoot, file));
    if (!report) continue;
    if (report.overall !== 'PASS') for (const b of report.blockers || []) blockers.push(`${label}: ${clip(b, 400)}`);
    if (report.overall === 'PENDING_CONFIGURATION' && (report.blockers || []).length === 0) blockers.push(`${label}: PENDING_CONFIGURATION`);
  }
  const issueContext = load(path.join(outRoot, 'issue', 'issue-context.json'));
  // (The verdict section above already lists the findings; this stays for runs whose verdict artifact is unavailable.)
  if (!verdict && issueContext && issueContext.validation && issueContext.validation.valid === false) for (const e of issueContext.validation.errors) blockers.push(`Issue form: ${clip(e, 300)}`);
  if (blockers.length > 0) lines.push('### Blockers', '', ...blockers.map((b) => `- ${b}`), '');

  const manual = path.join(outRoot, 'manual');
  const results = load(path.join(manual, 'manual-execution-results.json'));
  const cases = load(path.join(manual, 'manual-test-cases.json'));
  // The validation report is uploaded on every run; the (full) validated artifact set only when validation passed.
  const manifest = load(path.join(manual, 'artifact-manifest.json')) || load(path.join(outRoot, 'manual-report', 'artifact-manifest.json'));
  const manualValid = Boolean(manifest && manifest.validation && manifest.validation.passed === true);
  if (manifest && !manualValid) {
    lines.push('### Manual test results', '', '⚠️ The manual-testing artifacts **failed validation**, so their content is withheld from this comment (the raw run is available to maintainers in the workflow artifacts).', '', ...(manifest.validation.errors || []).slice(0, 8).map((e) => `- ${clip(e, 240)}`), '');
  } else if (manualValid && results && cases) {
    const byId = new Map(results.executions.map((e) => [e.testCaseId, e]));
    const s = results.summary;
    lines.push('### Manual test cases and execution results', '', `PASS ${s.pass} · FAIL ${s.fail} · BLOCKED ${s.blocked} · NOT_EXECUTED ${s.notExecuted}`, '', '| Test case | Title | Status | Actual result |', '|---|---|---|---|');
    for (const c of cases.testCases) {
      const e = byId.get(c.id);
      lines.push(`| ${c.id} | ${clip(c.title, 120)} | ${e ? e.status : 'NOT_EXECUTED'} | ${clip(e?.actualResult, 200)} |`);
    }
    lines.push('');
  }
  const defects = manualValid ? load(path.join(manual, 'defects.json')) : null;
  if (defects) {
    lines.push('### Defects', '');
    if (defects.defects.length === 0) lines.push('No application defects were identified.', '');
    else lines.push(...defects.defects.map((d) => `- **${d.id}** (${d.severity}) ${clip(d.title, 160)} — ${d.testCaseIds.join(', ')}`), '');
  }

  const automation = load(path.join(outRoot, 'automation', 'automation-result.json'));
  if (automation) {
    lines.push('### Automation coverage', '', `Decision: **${automation.decision}**`, '', '| Test case | Coverage | Feature | Tags |', '|---|---|---|---|');
    for (const c of automation.coverage) lines.push(`| ${c.testCaseId} | ${c.status} | \`${clip(c.featureFile, 80)}\` | ${c.tags.join(' ')} |`);
    lines.push('');
    if (automation.filesChanged.length > 0) lines.push('Generated or modified scripts:', ...automation.filesChanged.map((f) => `- \`${clip(f.path, 100)}\` (${f.action}) — ${clip(f.reason, 160)}`), '');
    else lines.push('No automation scripts were generated or modified.', '');
    if (automation.preExistingViolations.length > 0) lines.push(`Pre-existing rule violations noted (not changed): ${automation.preExistingViolations.length}`, '');
  }

  const execution = load(path.join(outRoot, 'execution', 'execution-summary.json'));
  if (execution) {
    const last = execution.attempts[execution.attempts.length - 1];
    lines.push('### Scoped execution', '', `Result: **${execution.finalStatus}** · attempts ${execution.attempts.length} · corrections ${execution.corrections.used}/${execution.corrections.max}${last ? ` · scenarios ${last.totals.scenarios} (passed ${last.totals.passed}, failed ${last.totals.failed})` : ''}`, '');
    const failing = execution.attempts.flatMap((a) => a.failures.map((f) => ({ ...f, attempt: a.n })));
    if (failing.length > 0) lines.push('| Attempt | Scenario | Classification | Confidence |', '|---|---|---|---|', ...failing.map((f) => `| ${f.attempt} | ${clip(f.scenario, 100)} | ${f.classification} | ${f.confidence} |`), '');
    for (const note of execution.notes || []) lines.push(`- ${clip(note, 200)}`);
    if ((execution.notes || []).length) lines.push('');
  }

  const review = load(path.join(outRoot, 'review', 'review-result.json'));
  if (review) {
    lines.push('### Quality review', '', `Status: **${review.status}** — ${clip(review.summary, 500)}`, '');
    const notable = review.findings.filter((f) => !f.preExisting).slice(0, 10);
    if (notable.length > 0) lines.push(...notable.map((f) => `- [${f.severity}] ${clip(f.file, 80)}${f.line ? `:${f.line}` : ''} — ${clip(f.issue, 200)}`), '');
  }

  lines.push('### Artifacts and pull request', '', `- Workflow run and artifacts: ${runUrl}`);
  if (prUrl) lines.push(`- Draft pull request: ${prUrl}${branch ? ` (branch \`${branch}\`)` : ''}`);
  else lines.push('- Draft pull request: none (no meaningful code or documentation changes, or a blocker prevented it)');
  lines.push('', '_Generated by the AI QA workflow. Nothing here was merged and the issue was not closed. Artifact retention is limited; screenshots and raw browser data are not published here._');

  let body = lines.join('\n');
  if (body.length > MAX_COMMENT_CHARS) body = `${body.slice(0, MAX_COMMENT_CHARS - 200)}\n\n_(comment truncated; see the workflow run)_`;
  return body;
}

module.exports = { renderComment, JOBS, MAX_COMMENT_CHARS };
