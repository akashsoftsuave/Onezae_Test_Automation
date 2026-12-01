'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { redactText } = require('./sanitize');
const { summarizeCucumberReport } = require('./classify');
const { REPO_ROOT, readJson, ensureDir } = require('./util');

const TAG_RE = /^@[A-Za-z0-9_-]+$/;

/**
 * Environment for the Cucumber child (which executes generated, not-yet-human-reviewed code).
 * It keeps what the existing framework needs (BASE_URL, QA_*, ADMIN_LANDING_PATH, timeouts, ...) and drops every
 * credential that tests have no business seeing: Anthropic/Claude credentials, GitHub tokens and Actions runtime tokens.
 */
const TEST_ENV_DENY = /^(?:ANTHROPIC_|CLAUDE_CODE_|GH_|GITHUB_TOKEN$|ACTIONS_(?:RUNTIME|ID_TOKEN)|AI_QA_AUTH|AWS_|AZURE_|GOOGLE_)|(?:_TOKEN|_API_KEY|_SECRET)$/i;

// Credential-looking names beyond the list above (passwords, passphrases, cookies, connection strings). The QA variables the framework needs
// (QA_ADMIN_PASSWORD ...) are approved by name and are the ONLY credentials generated test code ever receives.
const SECRET_LIKE = /(?:_PASSWORD|_PASSWD|_PASSPHRASE|_CREDENTIALS?|_PRIVATE_KEY|_COOKIE|_DSN|_CONNECTION_STRING)$|^(?:DATABASE_URL|REDIS_URL|MONGO(?:DB)?_URI)$/i;
const APPROVED_QA = /^QA_(?:ADMIN|RIDER|DRIVER|SYNTHETIC)_/;

function buildTestEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !TEST_ENV_DENY.test(key) && (APPROVED_QA.test(key) || !SECRET_LIKE.test(key))) out[key] = value;
  }
  return out;
}

/**
 * Builds argv for the EXISTING Cucumber runner (`npm test` -> support/run-tests-with-report.js).
 * Everything is validated and passed as an argument vector: no shell, no interpolation.
 */
function buildCucumberArgs({ paths, tags, allowedPaths }) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('At least one feature path is required');
  for (const p of paths) {
    if (!allowedPaths.includes(p)) throw new Error(`Feature path is not part of the target module: ${p}`);
  }
  if (!Array.isArray(tags) || tags.length === 0) throw new Error('At least one scenario tag is required (the full suite is never run)');
  for (const t of tags) if (!TAG_RE.test(t)) throw new Error(`Invalid tag: ${String(t).slice(0, 40)}`);
  return [path.join('support', 'run-tests-with-report.js'), ...paths, '--tags', [...new Set(tags)].join(' or ')];
}

function runCucumber({ args, repoRoot = REPO_ROOT, env = process.env, timeoutMs = 15 * 60 * 1000, secretValues = [] }) {
  const reportFile = path.join(repoRoot, 'reports', 'cucumber-report.json');
  fs.rmSync(reportFile, { force: true });
  const run = spawnSync(process.execPath, args, { cwd: repoRoot, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const log = redactText(`${run.stdout || ''}\n${run.stderr || ''}`, { secretValues, redactPhones: false });
  let report = null;
  if (fs.existsSync(reportFile)) {
    try { report = readJson(reportFile); } catch { report = null; }
  }
  return { exitCode: run.status, timedOut: run.error?.code === 'ETIMEDOUT', spawnError: run.error && run.error.code !== 'ETIMEDOUT' ? run.error.message : null, log, report };
}

function saveAttemptArtifacts({ repoRoot = REPO_ROOT, attemptDir, log }) {
  ensureDir(attemptDir);
  const reports = path.join(repoRoot, 'reports');
  if (fs.existsSync(path.join(reports, 'cucumber-report.json'))) fs.copyFileSync(path.join(reports, 'cucumber-report.json'), path.join(attemptDir, 'cucumber-report.json'));
  if (fs.existsSync(path.join(reports, 'html-report'))) fs.cpSync(path.join(reports, 'html-report'), path.join(attemptDir, 'html-report'), { recursive: true });
  fs.writeFileSync(path.join(attemptDir, 'run.log'), log.slice(-200_000), 'utf8');
}

/**
 * Executes the scoped run with at most `maxCorrections` bounded correction attempts.
 * `corrector` is injected (production: a separate Claude session without QA credentials).
 * Failures are never hidden: every attempt is recorded and the final status reflects the last run
 * merged with failures that were not eligible for correction.
 */
async function executeWithCorrections({ paths, tags, allowedPaths, tagIndex, maxCorrections, corrector, runner = runCucumber, saver = saveAttemptArtifacts, executionDir, env = process.env, secretValues = [], repoRoot = REPO_ROOT }) {
  const attempts = [];
  let correctionsUsed = 0;
  let currentTags = tags;
  const outstanding = new Map(); // key -> failure
  const keyOf = (f) => `${f.scenario}|${f.tags.join(',')}`;
  const notes = [];
  let finalStatus = 'ERROR';

  for (let n = 0; ; n += 1) {
    const args = buildCucumberArgs({ paths, tags: currentTags, allowedPaths });
    const run = runner({ args, env, secretValues, repoRoot });
    const attemptDir = path.join(executionDir, `attempt-${n}`);
    saver({ repoRoot, attemptDir, log: run.log });

    if (!run.report) {
      attempts.push({ n, command: `node ${args.join(' ')}`.slice(0, 500), exitCode: run.exitCode ?? null, totals: { scenarios: 0, passed: 0, failed: 0, undefined: 0, skipped: 0 }, failures: [] });
      notes.push(run.timedOut ? 'The Cucumber run timed out.' : run.spawnError ? `The Cucumber run could not start: ${run.spawnError}` : 'The Cucumber run produced no JSON report.');
      finalStatus = 'ERROR';
      break;
    }
    const summary = summarizeCucumberReport(run.report, { tagIndex, secretValues });
    attempts.push({ n, command: `node ${args.join(' ')}`.slice(0, 500), exitCode: run.exitCode ?? null, totals: summary.totals, failures: summary.failures });

    // Merge: scenarios that ran in this attempt replace their previous state.
    const ranTags = new Set(currentTags);
    for (const [key, failure] of [...outstanding]) if (failure.tags.some((t) => ranTags.has(t))) outstanding.delete(key);
    for (const failure of summary.failures) outstanding.set(keyOf(failure), failure);

    // A run is PASSED only when scenarios really ran and every one executed at least one passing step. Zero scenarios,
    // zero steps or all-skipped steps prove nothing and are an ERROR, never PASSED.
    const realFailures = [...outstanding.values()].filter((f) => f.classification !== 'FIXTURE_UNAVAILABLE');
    if (realFailures.length === 0 && (summary.totals.scenarios === 0 || summary.unproven > 0)) {
      notes.push(summary.totals.scenarios === 0 ? 'No scenario ran for the requested tags; nothing was verified.' : `${summary.unproven} scenario(s) executed no passing step (zero steps or all skipped); nothing was verified for them.`);
      finalStatus = 'ERROR';
      break;
    }
    if (outstanding.size === 0) { finalStatus = 'PASSED'; break; }
    if (realFailures.length === 0) {
      // Every outstanding scenario needs an approved synthetic fixture that is not provisioned. That is BLOCKED: not a pass,
      // not a defect, not something a correction session can fix, and never answered with substitute data.
      notes.push(`${outstanding.size} scenario(s) BLOCKED: an approved synthetic test-data fixture is not provisioned. No correction attempted and no substitute data used.`);
      finalStatus = 'BLOCKED';
      break;
    }
    finalStatus = 'FAILED';

    const fixable = summary.failures.filter((f) => f.classification === 'AUTOMATION_CODE_DEFECT');
    if (fixable.length === 0) { notes.push('No failure is classified as an automation-code defect; no correction attempted.'); break; }
    if (correctionsUsed >= maxCorrections) { notes.push(`Correction limit reached (${maxCorrections}); remaining failures are reported as-is.`); break; }

    correctionsUsed += 1;
    const outcome = await corrector({ attempt: correctionsUsed, failures: fixable });
    if (!outcome || outcome.status !== 'OK') {
      notes.push(`Correction attempt ${correctionsUsed} did not complete (${outcome?.status || 'no result'}).`);
      break;
    }
    currentTags = [...new Set(fixable.flatMap((f) => f.tags.filter((t) => TAG_RE.test(t) && tags.includes(t))))];
    if (currentTags.length === 0) { notes.push('Could not derive rerun tags for the corrected scenarios.'); break; }
  }

  return { finalStatus, attempts, corrections: { used: correctionsUsed, max: maxCorrections }, notes, outstanding: [...outstanding.values()] };
}

/**
 * Files the run depends on that are NOT in the checkout: the feature files it will execute and every file the automation agent
 * says it created or modified. A non-empty answer means the patch was never applied (missing, empty or rejected), so there is
 * nothing real to execute and the run must not start. (Regression: issue #5 run 46633935308 declared four created files, none
 * existed, Cucumber matched no scenario and the run was reported PASSED.)
 */
function findMissingAutomationFiles({ repoRoot = REPO_ROOT, executionPaths = [], declaredFiles = [] }) {
  return [...new Set([...executionPaths, ...declaredFiles])].filter((rel) => typeof rel === 'string' && !fs.existsSync(path.join(repoRoot, rel)));
}

module.exports = { buildTestEnv, TEST_ENV_DENY, buildCucumberArgs, runCucumber, saveAttemptArtifacts, executeWithCorrections, findMissingAutomationFiles, TAG_RE };
