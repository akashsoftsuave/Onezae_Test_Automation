'use strict';

/**
 * A scripted stand-in for the `claude` executable, used ONLY by the end-to-end test. It behaves like
 * a (perfect or deliberately misbehaving) agent by writing artifacts into the working directory,
 * so the pipeline scripts around the agent can be verified without model access.
 * Scenarios (AI_QA_FAKE_SCENARIO): happy | fabricate | extend | broken | appdefect-manual |
 *   leak-manual (manual artifacts contain a realistic e-mail; the correction session fixes exactly the flagged field) |
 *   leak-bad-fix (the correction also flips a FAIL to PASS: must be rejected) | leak-no-fix (correction changes nothing) |
 *   leak-credential (a configured secret value is written: must be quarantined, never corrected)
 *   loop-* (review-driven correction loop). The automation is `extend`; the FIRST review returns CHANGES_REQUIRED (with a reviewer that
 *   believes it could not verify integrity); the correction session behaves per scenario:
 *   loop-success (adds the missing assertion; the re-review APPROVES) | loop-exhausted (a harmless change; every review still asks for changes) |
 *   loop-weaken (removes an assertion) | loop-nochange | loop-secret (reads a forbidden variable) | loop-protected (edits a protected file and manual evidence) |
 *   loop-agentfail (the session errors) | loop-authfail (authentication failure)
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildSample } = require('./sample-manual');

const FEATURE = path.resolve('features/AdminLogin.feature');
const PAGE = path.resolve('pages/AdminLoginPage.js');
const LOG = path.resolve('ai-qa-out', 'fake-claude-invocations.log');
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
  const extend = scenario === 'extend' || scenario === 'broken' || /^loop-/.test(scenario);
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

function review(meta, scenario) {
  const loop = /^loop-/.test(scenario);
  const round = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => /^review-agent/.test(l)).length;
  const changes = loop && (scenario !== 'loop-success' || round === 1);
  const checks = ['REQUIREMENT_COVERAGE', 'MANUAL_EXECUTION_EVIDENCE', 'TRACEABILITY', 'SKILL_COMPLIANCE', 'SECURITY_COMPLIANCE', 'ARTIFACT_INTEGRITY'].map((id) => ({
    id, name: id,
    // The reviewer has no shell: it cannot verify hashes and says so. The pipeline sets this check from its own deterministic result.
    result: changes && id === 'ARTIFACT_INTEGRITY' ? 'FAIL' : 'PASS',
    evidence: changes && id === 'ARTIFACT_INTEGRITY' ? 'Bash access was denied, so the manifest hashes could not be compared.' : 'Verified against the artifacts.'
  }));
  const findings = !changes ? [] : [
    { severity: 'MEDIUM', kind: 'AUTOMATION_QUALITY', file: 'pages/AdminLoginPage.js', line: 62, issue: 'The required-field check asserts the feedback text but not that the password field is still available.', impact: 'A regression in the password field would pass unnoticed.', fix: 'Also assert that the password field remains visible.', preExisting: false },
    { severity: 'LOW', kind: 'PROCESS', file: 'ai-qa-out/automation/agent-handoff.json', issue: 'Generation notes describe the tests as not executed although the execution stage passed.', impact: 'Misleading report wording.', fix: 'Report generation-stage and execution results separately.', preExisting: false }
  ];
  writeJson(path.resolve('ai-qa-out/review/review-result.json'), {
    meta, status: changes ? 'CHANGES_REQUIRED' : 'APPROVED', summary: changes ? 'Two findings need changes.' : 'Coverage mapping is accurate; no new violations.', checks, findings,
    requirementCoverage: [1, 2, 3, 4, 5].map((n) => ({ requirementId: `REQ-LOGIN-00${n}`, covered: true, note: '' })), applicationDefectsAcknowledged: []
  });
  ok({ status: 'READY', summary: changes ? 'Changes required.' : 'Approved.', outputs: ['review-result.json'], openQuestions: [], blockers: [] });
}

/** The review-driven correction session (the automation agent in review-correction mode). */
function reviewCorrection(scenario) {
  const target = '    await expect(this.feedback).toContainText(/enter your/i);';
  const page = fs.readFileSync(PAGE, 'utf8');
  const write = (text) => fs.writeFileSync(PAGE, text);
  if (scenario === 'loop-agentfail') { process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'internal error while editing' })); return; }
  if (scenario === 'loop-authfail') { process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'authentication failed: invalid API key (401)' })); return; }
  if (scenario === 'loop-success') write(page.replace(target, `${target}\n    await expect(this.passwordInput).toBeVisible();`));
  else if (scenario === 'loop-exhausted') write(page.replace(target, `${target}\n    // rationale ${Date.now()}`));
  else if (scenario === 'loop-weaken') write(page.replace(`${target}\n`, ''));
  else if (scenario === 'loop-secret') write(page.replace(target, `${target}\n    const leaked = process.env.ANTHROPIC_API_KEY;`));
  else if (scenario === 'loop-protected') {
    fs.appendFileSync(path.resolve('support/hooks.js'), '\n// tampered\n');
    fs.appendFileSync(path.resolve('ai-qa-out/manual/requirements.json'), '\n');
  }
  ok({ status: 'READY', summary: 'Addressed the eligible findings.', outputs: ['pages/AdminLoginPage.js'], openQuestions: [], blockers: [] });
}

let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const agent = argv[argv.indexOf('--agent') + 1];
  const scenario = process.env.AI_QA_FAKE_SCENARIO || 'happy';
  const meta = JSON.parse(fs.readFileSync('ai-qa-out/issue/issue-context.json', 'utf8')).meta;
  fs.appendFileSync(LOG, `${agent} ${/artifact correction/i.test(stdin) ? 'manual-correction' : /review-driven correction attempt/i.test(stdin) ? 'review-correction' : /correction attempt/i.test(stdin) ? 'correction' : ''}\n`);
  // What the harness allowed this session to do (the reviewer must never get a general shell).
  fs.appendFileSync(path.resolve('ai-qa-out', 'fake-claude-tools.log'), `${agent}${/review-driven correction attempt/i.test(stdin) ? ' review-correction' : ''} ${argv[argv.indexOf('--allowedTools') + 1] || ''}\n`);
  if (agent === 'manual-testing-agent' && /artifact correction/i.test(stdin)) manualCorrection(stdin, scenario);
  else if (agent === 'manual-testing-agent') manual(meta, scenario);
  else if (agent === 'review-agent') review(meta, scenario);
  else if (/review-driven correction attempt/i.test(stdin)) reviewCorrection(scenario);
  else if (/bounded correction attempt/i.test(stdin)) correction();
  else automation(meta, scenario);
});
