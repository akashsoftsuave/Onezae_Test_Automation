'use strict';

/**
 * A scripted stand-in for the `claude` executable, used ONLY by the end-to-end test. It behaves like
 * a (perfect or deliberately misbehaving) agent by writing artifacts into the working directory,
 * so the pipeline scripts around the agent can be verified without model access.
 * Scenarios (AI_QA_FAKE_SCENARIO): happy | fabricate | extend | broken | appdefect-manual |
 *   leak-manual (manual artifacts contain a realistic e-mail; the correction session fixes exactly the flagged field) |
 *   leak-bad-fix (the correction also flips a FAIL to PASS: must be rejected) | leak-no-fix (correction changes nothing) |
 *   leak-credential (a configured secret value is written: must be quarantined, never corrected)
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildSample } = require('./sample-manual');

const FEATURE = path.resolve('features/AdminLogin.feature');
const NAMES = ['Display the required login controls', 'Reject blank credentials with visible validation', 'Authenticate with a valid QA email and password', 'Reject a known QA email or username with an incorrect password', 'Reject an unregistered synthetic identifier'];
const ok = (structured, extra = {}) => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, total_cost_usd: 0.01, session_id: 'fake', structured_output: structured, result: 'done', ...extra }));
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };

function manual(meta, scenario) {
  const dir = path.resolve('ai-qa-out/manual');
  buildSample(dir, meta, { defect: scenario === 'appdefect-manual' || /^leak-/.test(scenario) });
  fs.rmSync(path.join(dir, 'agent-handoff.json'), { force: true });
  if (/^leak-/.test(scenario)) {
    const file = path.join(dir, 'requirements.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.requirements[0].description = scenario === 'leak-credential'
      ? `Sign in with the password ${process.env.AI_QA_FAKE_LEAK_VALUE} as agreed.`
      : 'The admin login must work for real.person@company.in as discussed in the issue.';
    writeJson(file, data);
  }
  if (scenario === 'fabricate') {
    const file = path.join(dir, 'browser-observations.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.observations[2].auditSeq = 999; // evidence that was never recorded by the harness
    writeJson(file, data);
  }
  ok({ status: 'READY', summary: 'Executed five Login scenarios.', outputs: ['requirements.json', 'manual-test-cases.json', 'manual-execution-results.json'], openQuestions: [], blockers: [] });
}

function setPath(root, jsonPath, value) {
  const parts = [...jsonPath.replace(/^\$/, '').matchAll(/\.([A-Za-z_]\w*)|\[(\d+)\]/g)].map((m) => (m[1] !== undefined ? m[1] : Number(m[2])));
  let node = root;
  parts.slice(0, -1).forEach((p) => { node = node[p]; });
  node[parts[parts.length - 1]] = value;
}

function manualCorrection(stdin, scenario) {
  const requestPath = /(ai-qa-out\/manual-correction\/correction-request-\d+\.json)/.exec(stdin)[1];
  const request = JSON.parse(fs.readFileSync(path.resolve(requestPath), 'utf8'));
  if (scenario !== 'leak-no-fix') {
    for (const d of request.diagnostics.filter((x) => x.category === 'sensitive-content' && x.file && x.path)) {
      const file = path.resolve('ai-qa-out/manual', d.file);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      setPath(data, d.path, 'the registered admin e-mail address (QA_ADMIN_EMAIL)');
      if (scenario === 'leak-bad-fix') data.requirements[1].title = 'Reworded without permission';
      writeJson(file, data);
    }
  }
  if (scenario === 'leak-bad-fix') {
    const resultsFile = path.resolve('ai-qa-out/manual/manual-execution-results.json');
    const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    const failing = results.executions.find((e) => e.status === 'FAIL');
    if (failing) { failing.status = 'PASS'; failing.steps.forEach((st) => { st.status = 'PASS'; }); failing.defectIds = []; }
    writeJson(resultsFile, results);
  }
  ok({ status: 'READY', summary: 'Replaced the flagged fields.', outputs: ['requirements.json'], openQuestions: [], blockers: [] });
}

function automation(meta, scenario) {
  const dir = path.resolve('ai-qa-out/automation');
  const manualResults = JSON.parse(fs.readFileSync('ai-qa-out/manual/manual-execution-results.json', 'utf8'));
  const status = new Map(manualResults.executions.map((e) => [e.testCaseId, e.status]));
  const extend = scenario === 'extend' || scenario === 'broken';
  if (extend) {
    const step = scenario === 'broken' ? 'When I perform an action nobody implemented' : 'When I open the admin login page';
    fs.appendFileSync(FEATURE, `\n  @Regression @LOGIN-099 @Login\n  Scenario: Display the required login controls once more\n    Given the application URL is configured\n    ${step}\n    Then the Log In button should be visible\n`);
  }
  const coverage = NAMES.map((name, i) => ({
    testCaseId: `MTC-LOGIN-00${i + 1}`, requirementIds: [`REQ-LOGIN-00${i + 1}`], status: extend && i === 0 ? 'PARTIAL' : 'COVERED', featureFile: 'features/AdminLogin.feature',
    scenarioName: name, tags: extend && i === 0 ? ['@LOGIN-001', '@LOGIN-099'] : [`@LOGIN-00${i + 1}`], rationale: 'Existing scenario asserts the behaviour; no duplicate generated.'
  }));
  writeJson(path.join(dir, 'automation-result.json'), {
    meta, decision: extend ? 'EXTENDED_EXISTING' : 'NO_CHANGES_EXISTING_COVERAGE', coverage,
    filesChanged: extend ? [{ path: 'features/AdminLogin.feature', action: 'modified', reason: 'extra scenario for MTC-LOGIN-001' }] : [],
    executionTags: coverage.flatMap((c) => c.tags).filter((t, i, a) => a.indexOf(t) === i), executionPaths: ['features/AdminLogin.feature'], duplicateFindings: [],
    preExistingViolations: [{ file: 'step_definitions/AdminLogin.steps.js', rule: 'Steps contain assertions and test-data generation', note: 'Reported only; not rewritten.' }]
  });
  writeJson(path.join(dir, 'traceability-matrix.json'), {
    meta, stage: 'automation', rows: coverage.map((c, i) => ({
      requirementId: c.requirementIds[0], acceptanceCriterionIds: [`AC-LOGIN-00${i + 1}-1`], testCaseId: c.testCaseId, manualStatus: status.get(c.testCaseId),
      defectIds: status.get(c.testCaseId) === 'FAIL' ? ['DEF-001'] : [], automation: { status: c.status, featureFile: c.featureFile, scenarioName: c.scenarioName, tags: c.tags }
    }))
  });
  ok({ status: 'READY', summary: extend ? 'Extended coverage.' : 'All scenarios already covered.', outputs: ['automation-result.json'], openQuestions: [], blockers: [] });
}

function correction() {
  const text = fs.readFileSync(FEATURE, 'utf8').replace('When I perform an action nobody implemented', 'When I open the admin login page');
  fs.writeFileSync(FEATURE, text);
  ok({ status: 'READY', summary: 'Replaced the unbound step with the existing binding.', outputs: ['features/AdminLogin.feature'], openQuestions: [], blockers: [] });
}

function review(meta) {
  const checks = ['REQUIREMENT_COVERAGE', 'MANUAL_EXECUTION_EVIDENCE', 'TRACEABILITY', 'SKILL_COMPLIANCE', 'SECURITY_COMPLIANCE', 'ARTIFACT_INTEGRITY'].map((id) => ({ id, name: id, result: 'PASS', evidence: 'Verified against the artifacts.' }));
  writeJson(path.resolve('ai-qa-out/review/review-result.json'), {
    meta, status: 'APPROVED', summary: 'Coverage mapping is accurate; no new violations.', checks, findings: [],
    requirementCoverage: [1, 2, 3, 4, 5].map((n) => ({ requirementId: `REQ-LOGIN-00${n}`, covered: true, note: '' })), applicationDefectsAcknowledged: []
  });
  ok({ status: 'READY', summary: 'Approved.', outputs: ['review-result.json'], openQuestions: [], blockers: [] });
}

let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const agent = argv[argv.indexOf('--agent') + 1];
  const scenario = process.env.AI_QA_FAKE_SCENARIO || 'happy';
  const meta = JSON.parse(fs.readFileSync('ai-qa-out/issue/issue-context.json', 'utf8')).meta;
  fs.appendFileSync(path.resolve('ai-qa-out', 'fake-claude-invocations.log'), `${agent} ${/artifact correction/i.test(stdin) ? 'manual-correction' : /correction attempt/i.test(stdin) ? 'correction' : ''}\n`);
  if (agent === 'manual-testing-agent' && /artifact correction/i.test(stdin)) manualCorrection(stdin, scenario);
  else if (agent === 'manual-testing-agent') manual(meta, scenario);
  else if (agent === 'review-agent') review(meta);
  else if (/bounded correction attempt/i.test(stdin)) correction();
  else automation(meta, scenario);
});
