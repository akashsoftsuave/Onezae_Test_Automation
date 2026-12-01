'use strict';

/**
 * Builds a complete, valid manual-stage artifact set (synthetic data). Used as:
 *  - the reference sample agents read (ai-qa/examples/manual-sample, written with --write),
 *  - the baseline fixture the validator tests mutate.
 */

const fs = require('node:fs');
const path = require('node:path');

const META = { schemaVersion: '1.0.0', issueNumber: 1, runId: '100', commitSha: '0123456789abcdef', targetModule: 'Login', environment: 'QA' };
// 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const CASES = [
  { n: 1, title: 'Login page displays the required controls', type: 'ui', status: 'PASS' },
  { n: 2, title: 'Blank credentials are rejected with required-field validation', type: 'validation', status: 'PASS' },
  { n: 3, title: 'Valid QA credentials reach the dashboard', type: 'positive', status: 'PASS' },
  { n: 4, title: 'Known user with an incorrect password is rejected', type: 'negative', status: 'PASS' },
  { n: 5, title: 'Unregistered identifier is rejected (SAMPLE: illustrative defect)', type: 'negative', status: 'FAIL' }
];
const id = (prefix, n, width = 3) => `${prefix}-${String(n).padStart(width, '0')}`;

function buildSample(dir, meta = META, { defect = true } = {}) {
  const cases = defect ? CASES : CASES.map((c) => ({ ...c, status: 'PASS', title: c.title.replace(' (SAMPLE: illustrative defect)', '') }));
  fs.mkdirSync(path.join(dir, 'audit'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');

  const requirements = { meta, requirements: cases.map((c) => ({
    id: `REQ-LOGIN-${String(c.n).padStart(3, '0')}`, title: c.title, description: `The admin login must satisfy: ${c.title}.`,
    source: { type: 'issue', ref: 'Issue acceptance criterion' }, priority: 'P1', clarificationRequired: false,
    acceptanceCriteria: [{ id: `AC-LOGIN-${String(c.n).padStart(3, '0')}-1`, text: c.title }]
  })) };

  const testCases = { meta, testPlan: { objective: 'Verify the admin login behaviour in the QA environment.', scope: 'Five Login scenarios from the issue.', approach: 'Execute each scenario in a real browser; verify visible state through accessibility snapshots.' }, testCases: cases.map((c) => ({
    id: `MTC-LOGIN-${String(c.n).padStart(3, '0')}`, title: c.title, requirementIds: [`REQ-LOGIN-${String(c.n).padStart(3, '0')}`], priority: 'P1', type: c.type,
    preconditions: ['The QA login page is reachable'],
    testData: c.n === 3 ? [{ name: 'Admin e-mail', kind: 'secret-reference', secretName: 'QA_ADMIN_EMAIL' }, { name: 'Admin password', kind: 'secret-reference', secretName: 'QA_ADMIN_PASSWORD' }]
      : c.n === 5 ? [{ name: 'Unregistered identifier', kind: 'generated-synthetic', description: 'unregistered-<random>@example.invalid' }] : [],
    steps: [{ n: 1, action: 'Open the login page', expected: 'The login page is displayed' }, { n: 2, action: 'Perform the scenario action', expected: 'The documented outcome occurs' }],
    expectedResult: `Behaviour matches the requirement: ${c.title}.`, automationCandidate: true
  })) };

  // Audit log + observations: 3 audited calls per case (navigate, interact, snapshot).
  const audit = [];
  const observations = [];
  let seq = 0;
  const call = (tool, extra = {}) => {
    seq += 1;
    audit.push({ seq, ts: '2026-01-01T00:00:00.000Z', event: 'call', server: 'playwright', tool, toolUseId: `toolu_${seq}`, ...extra });
    audit.push({ seq, ts: '2026-01-01T00:00:01.000Z', event: 'result', tool, ok: true, responseBytes: 100 });
    return seq;
  };
  cases.forEach((c) => {
    const tc = `MTC-LOGIN-${String(c.n).padStart(3, '0')}`;
    const a = call('browser_navigate', { targetOrigin: 'https://qa.example.test' });
    const b = call('browser_click');
    const s = call('browser_snapshot');
    const base = observations.length;
    observations.push(
      { id: id('OBS', base + 1), testCaseId: tc, auditSeq: a, tool: 'browser_navigate', pageUrl: 'https://qa.example.test/login', pageTitle: 'OneZae Admin', summary: 'Opened the login page.' },
      { id: id('OBS', base + 2), testCaseId: tc, auditSeq: b, tool: 'browser_click', pageUrl: 'https://qa.example.test/login', summary: 'Performed the scenario action.' },
      { id: id('OBS', base + 3), testCaseId: tc, auditSeq: s, tool: 'browser_snapshot', pageUrl: 'https://qa.example.test/login', summary: 'Snapshot shows the resulting visible state.', snapshotFile: `snapshots/${tc.toLowerCase()}.txt` }
    );
    fs.writeFileSync(path.join(dir, 'snapshots', `${tc.toLowerCase()}.txt`), '- textbox "Email/Username*"\n- textbox "Password*"\n- button "Log In"\n', 'utf8');
  });
  fs.writeFileSync(path.join(dir, 'screenshots', 'mtc-login-001.png'), PNG);
  fs.writeFileSync(path.join(dir, 'audit', 'browser-audit.jsonl'), `${audit.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  const executions = cases.map((c, i) => {
    const tc = `MTC-LOGIN-${String(c.n).padStart(3, '0')}`;
    const fail = c.status === 'FAIL';
    return {
      testCaseId: tc, status: c.status, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z',
      expectedResult: `Behaviour matches the requirement: ${c.title}.`,
      actualResult: fail ? 'No failure message was displayed after submitting the unregistered identifier.' : 'The observed behaviour matched the requirement.',
      steps: [{ n: 1, actual: 'The login page was displayed.', status: 'PASS' }, { n: 2, actual: fail ? 'No visible failure feedback appeared.' : 'The documented outcome occurred.', status: fail ? 'FAIL' : 'PASS' }],
      evidence: [{ type: 'observation', observationIds: [id('OBS', i * 3 + 1), id('OBS', i * 3 + 3)] }, ...(c.n === 1 ? [{ type: 'screenshot', path: 'screenshots/mtc-login-001.png' }] : []), { type: 'snapshot', path: `snapshots/${tc.toLowerCase()}.txt` }],
      defectIds: fail ? ['DEF-001'] : []
    };
  });
  write('manual-execution-results.json', { meta, executions, summary: { total: 5, pass: defect ? 4 : 5, fail: defect ? 1 : 0, blocked: 0, notExecuted: 0 } });

  write('requirements.json', requirements);
  write('manual-test-cases.json', testCases);
  write('browser-observations.json', { meta, browserMode: 'playwright-mcp', observations });
  write('locator-catalog.json', { meta, locators: [
    { id: 'LOC-001', page: 'AdminLoginPage', element: 'Email/Username input', strategy: 'label', expression: "getByLabel('Email/Username*', { exact: true })", accessibleRole: 'textbox', accessibleName: 'Email/Username*', verifiedByObservationId: 'OBS-003', stability: 'stable', existingPageObjectProperty: 'emailUsernameInput' },
    { id: 'LOC-002', page: 'AdminLoginPage', element: 'Log In button', strategy: 'role', expression: "getByRole('button', { name: 'Log In', exact: true })", accessibleRole: 'button', accessibleName: 'Log In', verifiedByObservationId: 'OBS-003', stability: 'stable', existingPageObjectProperty: 'logInButton' }
  ] });
  write('defects.json', { meta, defects: !defect ? [] : [{
    id: 'DEF-001', title: 'SAMPLE ONLY: no failure feedback for an unregistered identifier', severity: 'HIGH', testCaseIds: ['MTC-LOGIN-005'], requirementIds: ['REQ-LOGIN-005'],
    stepsToReproduce: ['Open the login page', 'Submit an unregistered identifier and a synthetic password'], expected: 'A visible authentication failure message is displayed.', actual: 'No message was displayed.',
    evidence: [{ type: 'observation', observationIds: ['OBS-015'] }], status: 'OPEN'
  }] });
  write('traceability-matrix.json', { meta, stage: 'manual', rows: cases.map((c) => ({
    requirementId: `REQ-LOGIN-${String(c.n).padStart(3, '0')}`, acceptanceCriterionIds: [`AC-LOGIN-${String(c.n).padStart(3, '0')}-1`], testCaseId: `MTC-LOGIN-${String(c.n).padStart(3, '0')}`,
    manualStatus: c.status, defectIds: c.status === 'FAIL' ? ['DEF-001'] : [], automation: { status: 'PENDING' }
  })) });
  write('agent-handoff.json', { meta, fromAgent: 'manual-testing-agent', toAgent: 'automation-generation-agent', status: 'READY', summary: 'Sample handoff.', outputs: ['requirements.json', 'manual-test-cases.json'], openQuestions: [], blockers: [] });
  return dir;
}

if (require.main === module && process.argv[2] === '--write') {
  const target = path.resolve(process.argv[3] || 'ai-qa/examples/manual-sample');
  fs.rmSync(target, { recursive: true, force: true });
  buildSample(target);
  fs.writeFileSync(path.join(target, 'README.md'), '# Sample manual-stage artifacts\n\nSynthetic, illustrative data showing the exact shape of every artifact. **Do not copy its content, results or defects**: observe the real application and record what you actually saw. Regenerate with `node ai-qa/tests/fixtures/sample-manual.js --write`.\n', 'utf8');
  console.log(`sample written to ${target}`);
}

module.exports = { buildSample, META, CASES };
