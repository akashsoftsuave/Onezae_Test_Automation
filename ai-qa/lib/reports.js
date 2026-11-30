'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Deterministic Markdown reports rendered from the validated JSON artifacts. Rendering them in
 * code (not asking the model to write prose copies) guarantees the Markdown and the JSON agree.
 */

const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function generateManualReports({ dir, data }) {
  const requirements = data['requirements.json'];
  const cases = data['manual-test-cases.json'];
  const results = data['manual-execution-results.json'];
  const defects = data['defects.json'];
  const matrix = data['traceability-matrix.json'];
  const meta = requirements.meta;
  const header = `Issue #${meta.issueNumber} · run ${meta.runId} · commit ${meta.commitSha.slice(0, 7)} · module ${meta.targetModule} · environment ${meta.environment}`;

  const req = [`# Requirement analysis`, '', header, ''];
  for (const r of requirements.requirements) {
    req.push(`## ${r.id} — ${r.title} (${r.priority})`, '', r.description, '', `Source: ${r.source.type} — ${r.source.ref}`, '');
    if (r.clarificationRequired) req.push(`> **CLARIFICATION REQUIRED:** ${r.clarificationNote || 'see requirement'}`, '');
    req.push('Acceptance criteria:', ...r.acceptanceCriteria.map((a) => `- **${a.id}** ${a.text}`), '');
  }
  if (requirements.assumptions?.length) req.push('## Assumptions', ...requirements.assumptions.map((a) => `- ${a}`), '');
  if (requirements.outOfScope?.length) req.push('## Out of scope', ...requirements.outOfScope.map((a) => `- ${a}`), '');
  fs.writeFileSync(path.join(dir, 'requirement-analysis.md'), `${req.join('\n')}\n`, 'utf8');

  const statusOf = new Map(results.executions.map((e) => [e.testCaseId, e]));
  const tc = [`# Manual test cases and execution results`, '', header, '', '## Test plan', '', `**Objective:** ${cases.testPlan.objective}`, '', `**Scope:** ${cases.testPlan.scope}`, '', `**Approach:** ${cases.testPlan.approach}`, ''];
  tc.push('## Summary', '', '| Total | PASS | FAIL | BLOCKED | NOT_EXECUTED |', '|---|---|---|---|---|', `| ${results.summary.total} | ${results.summary.pass} | ${results.summary.fail} | ${results.summary.blocked} | ${results.summary.notExecuted} |`, '');
  for (const c of cases.testCases) {
    const exec = statusOf.get(c.id);
    tc.push(`## ${c.id} — ${c.title}`, '', `Status: **${exec ? exec.status : 'NOT_EXECUTED'}** · Priority ${c.priority} · Type ${c.type} · Requirements ${c.requirementIds.join(', ')}`, '');
    if (c.preconditions.length) tc.push('Preconditions:', ...c.preconditions.map((p) => `- ${p}`), '');
    if (c.testData.length) tc.push('Test data:', ...c.testData.map((d) => `- ${d.name} (${d.kind}${d.secretName ? `: secret ${d.secretName}` : ''})`), '');
    tc.push('| # | Action | Expected | Actual | Result |', '|---|---|---|---|---|');
    for (const step of c.steps) {
      const actual = exec?.steps.find((s) => s.n === step.n);
      tc.push(`| ${step.n} | ${cell(step.action)} | ${cell(step.expected)} | ${cell(actual?.actual)} | ${actual ? actual.status : 'NOT_EXECUTED'} |`);
    }
    tc.push('', `**Expected result:** ${c.expectedResult}`, '', `**Actual result:** ${exec?.actualResult || '(not executed)'}`, '');
    if (exec?.blockedReason) tc.push(`**Blocked reason:** ${exec.blockedReason}`, '');
    if (exec?.defectIds.length) tc.push(`Defects: ${exec.defectIds.join(', ')}`, '');
    if (exec?.evidence.length) tc.push('Evidence:', ...exec.evidence.map((e) => `- ${e.type}${e.path ? `: \`${e.path}\`` : ''}${e.observationIds ? ` (${e.observationIds.join(', ')})` : ''}`), '');
  }
  tc.push('## Traceability', '', '| Requirement | Test case | Manual | Defects | Automation |', '|---|---|---|---|---|');
  for (const r of matrix.rows) tc.push(`| ${r.requirementId} | ${r.testCaseId} | ${r.manualStatus} | ${r.defectIds.join(', ') || '—'} | ${r.automation.status} |`);
  fs.writeFileSync(path.join(dir, 'manual-test-cases.md'), `${tc.join('\n')}\n`, 'utf8');

  const df = [`# Defect report`, '', header, ''];
  if (defects.defects.length === 0) df.push('No defects were identified in the executed scenarios.', '');
  for (const d of defects.defects) {
    df.push(`## ${d.id} — ${d.title}`, '', `Severity: **${d.severity}** · Test cases: ${d.testCaseIds.join(', ')} · Requirements: ${d.requirementIds.join(', ')}`, '', 'Steps to reproduce:', ...d.stepsToReproduce.map((s, i) => `${i + 1}. ${s}`), '', `**Expected:** ${d.expected}`, '', `**Actual:** ${d.actual}`, '', 'Evidence:', ...d.evidence.map((e) => `- ${e.type}${e.path ? `: \`${e.path}\`` : ''}${e.observationIds ? ` (${e.observationIds.join(', ')})` : ''}`), '');
  }
  fs.writeFileSync(path.join(dir, 'defect-report.md'), `${df.join('\n')}\n`, 'utf8');
  return ['requirement-analysis.md', 'manual-test-cases.md', 'defect-report.md'];
}

module.exports = { generateManualReports };
