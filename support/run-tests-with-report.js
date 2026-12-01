const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const cucumberCli = path.join(
  projectRoot,
  'node_modules',
  '@cucumber',
  'cucumber',
  'bin',
  'cucumber.js'
);
const cucumberReport = path.join(projectRoot, 'reports', 'cucumber-report.json');
const reportGenerator = path.join(__dirname, 'report.js');

/**
 * What the Cucumber JSON report proves. A run is only evidence when at least one scenario really executed a step
 * (passed or failed). Zero scenarios (an empty features/ baseline, a tag filter that matches nothing) or scenarios that
 * executed nothing prove nothing and must never be reported as a successful run.
 */
function executionEvidence(file) {
  let features;
  try {
    features = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { readable: false, scenarios: 0, executed: 0 };
  }
  const scenarios = (Array.isArray(features) ? features : [])
    .flatMap((feature) => (Array.isArray(feature.elements) ? feature.elements : []))
    .filter((element) => element && element.type !== 'background');
  const executed = scenarios.filter((scenario) =>
    [...(scenario.before || []), ...(scenario.steps || []), ...(scenario.after || [])].some(
      (step) => step.result && ['passed', 'failed'].includes(step.result.status)
    )
  );
  return { readable: true, scenarios: scenarios.length, executed: executed.length };
}

fs.mkdirSync(path.dirname(cucumberReport), { recursive: true });
fs.rmSync(cucumberReport, { force: true });
// A previous run's HTML report must never be mistaken for (or published as) the result of this run.
fs.rmSync(path.join(path.dirname(cucumberReport), 'html-report'), { recursive: true, force: true });

const testRun = spawnSync(process.execPath, [cucumberCli, ...process.argv.slice(2)], {
  cwd: projectRoot,
  env: process.env,
  stdio: 'inherit'
});

if (testRun.error) {
  console.error(`Unable to start Cucumber: ${testRun.error.message}`);
}

const evidence = executionEvidence(cucumberReport);

if (testRun.status === 0 && !(evidence.readable && evidence.executed > 0)) {
  // Never a PASS and no HTML report: an empty "Automation Test Report" would look like a result.
  console.error(
    evidence.readable
      ? `NO_SCENARIOS_EXECUTED: ${evidence.scenarios} scenario(s) matched and none executed a step. `
      : 'NO_SCENARIOS_EXECUTED: Cucumber produced no readable JSON report. '
  );
  console.error('This is not a passing run and no application behaviour was verified.');
  process.exitCode = 1;
} else if (!evidence.readable || evidence.scenarios === 0) {
  // Cucumber itself failed and left no scenarios to render (bad path, configuration error): the failing exit status stands.
  process.exitCode = testRun.status || 1;
} else {
  const reportRun = spawnSync(process.execPath, [reportGenerator], {
    cwd: projectRoot,
    env: process.env,
    stdio: 'inherit'
  });

  if (reportRun.error) {
    console.error(`Unable to generate the HTML report: ${reportRun.error.message}`);
  }

  if (testRun.status !== 0) {
    process.exitCode = testRun.status || 1;
  } else if (reportRun.status !== 0) {
    process.exitCode = reportRun.status || 1;
  }
}
