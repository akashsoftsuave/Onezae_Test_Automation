'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ARTIFACT_SCHEMAS, validate } = require('./schemas');
const { findSensitive } = require('./sanitize');
const { listFiles, readJson, toPosix, REPO_ROOT } = require('./util');
const { verifyPatch } = require('./patch-tools');
const { stateChangingMethods } = require('./patch-gate');

function loadValidated(dir, file, errors) {
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required artifact: ${file}`);
    return null;
  }
  let parsed;
  try {
    parsed = readJson(full);
  } catch (error) {
    errors.push(`${file} is not valid JSON: ${error.message.slice(0, 120)}`);
    return null;
  }
  const result = validate(ARTIFACT_SCHEMAS[file], parsed);
  if (!result.valid) {
    errors.push(...result.errors.map((e) => `${file}: ${e}`));
    return null;
  }
  return parsed;
}

function metaMatches(parsed, runContext) {
  return JSON.stringify(Object.entries(parsed.meta).sort()) === JSON.stringify(Object.entries(runContext.meta).sort());
}

function scanText(dir, errors, secretValues) {
  for (const file of listFiles(dir)) {
    if (!['.json', '.md', '.txt', '.patch', '.log'].includes(path.extname(file).toLowerCase())) continue;
    for (const finding of findSensitive(fs.readFileSync(file, 'utf8'), { secretValues, checkPhones: false })) {
      errors.push(`${toPosix(path.relative(dir, file))}: sensitive content detected (${finding.type})`);
    }
  }
}

/** Validates the automation-generation stage output against the manual stage and the repository. */
function validateAutomationStage({ dir, manualDir, runContext, repoRoot = REPO_ROOT, secretValues = [] }) {
  const errors = [];
  const warnings = [];
  const result = loadValidated(dir, 'automation-result.json', errors);
  const matrix = loadValidated(dir, 'traceability-matrix.json', errors);
  const handoff = loadValidated(dir, 'agent-handoff.json', errors);
  const cases = loadValidated(manualDir, 'manual-test-cases.json', []);
  const requirements = loadValidated(manualDir, 'requirements.json', []);
  if (!cases || !requirements) errors.push('Manual artifacts could not be loaded for cross-validation');

  for (const [name, parsed] of [['automation-result.json', result], ['traceability-matrix.json', matrix], ['agent-handoff.json', handoff]]) {
    if (parsed && runContext && !metaMatches(parsed, runContext)) errors.push(`${name}: meta does not match the run context`);
  }

  if (result && cases) {
    const caseIds = new Set(cases.testCases.map((c) => c.id));
    const covered = new Set();
    const featureTagCache = new Map();
    const featureText = (rel) => {
      if (!featureTagCache.has(rel)) {
        const full = path.join(repoRoot, rel);
        featureTagCache.set(rel, fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null);
      }
      return featureTagCache.get(rel);
    };
    const moduleConfig = runContext?.moduleConfig;
    const changed = new Set(result.filesChanged.map((f) => f.path));

    for (const entry of result.coverage) {
      if (!caseIds.has(entry.testCaseId)) errors.push(`automation-result: unknown test case ${entry.testCaseId}`);
      covered.add(entry.testCaseId);
      const text = featureText(entry.featureFile);
      if (['COVERED', 'PARTIAL', 'NEW'].includes(entry.status)) {
        if (text === null) errors.push(`${entry.testCaseId}: feature file does not exist: ${entry.featureFile}`);
        else {
          if (moduleConfig && !moduleConfig.featureFiles.includes(entry.featureFile)) errors.push(`${entry.testCaseId}: ${entry.featureFile} is outside the module feature files`);
          if (!entry.scenarioName || !text.includes(entry.scenarioName)) errors.push(`${entry.testCaseId}: scenario "${entry.scenarioName || ''}" not found in ${entry.featureFile}`);
          for (const tag of entry.tags) if (!text.includes(tag)) errors.push(`${entry.testCaseId}: tag ${tag} not found in ${entry.featureFile}`);
        }
        if (entry.tags.length === 0) errors.push(`${entry.testCaseId}: ${entry.status} coverage requires at least one execution tag`);
      }
      if (['PARTIAL', 'NEW'].includes(entry.status) && !changed.has(entry.featureFile) && entry.status === 'NEW') {
        errors.push(`${entry.testCaseId}: NEW coverage but ${entry.featureFile} is not listed in filesChanged`);
      }
      if (entry.status === 'MISSING') warnings.push(`${entry.testCaseId}: automation coverage is MISSING`);
    }
    for (const id of caseIds) if (!covered.has(id)) errors.push(`automation-result: no coverage decision for ${id}`);

    const allTags = new Set(result.coverage.flatMap((c) => c.tags));
    for (const tag of result.executionTags) if (!allTags.has(tag)) errors.push(`executionTags contains ${tag}, which is not part of any coverage entry`);
    for (const rel of result.executionPaths) {
      if (moduleConfig && !moduleConfig.featureFiles.includes(rel)) errors.push(`executionPaths contains ${rel}, outside the module feature files`);
    }

    if (result.decision === 'NO_CHANGES_EXISTING_COVERAGE') {
      if (result.filesChanged.length > 0) errors.push('decision NO_CHANGES_EXISTING_COVERAGE must not list filesChanged');
      if (result.coverage.some((c) => !['COVERED', 'NOT_APPLICABLE'].includes(c.status))) errors.push('decision NO_CHANGES_EXISTING_COVERAGE requires every case to be COVERED or NOT_APPLICABLE');
    }
    if (['EXTENDED_EXISTING', 'NEW_AUTOMATION'].includes(result.decision) && result.filesChanged.length === 0) {
      errors.push(`decision ${result.decision} requires filesChanged`);
    }
    const writable = runContext?.writablePaths || ['features/', 'pages/', 'step_definitions/', 'utils/'];
    for (const f of result.filesChanged) {
      if (!writable.some((p) => f.path.startsWith(p))) errors.push(`filesChanged path is outside the writable areas: ${f.path}`);
    }
  }

  if (matrix && cases && result) {
    const byCase = new Map(result.coverage.map((c) => [c.testCaseId, c]));
    for (const row of matrix.rows) {
      const cov = byCase.get(row.testCaseId);
      if (matrix.stage !== 'automation') errors.push('traceability-matrix.json: stage must be "automation" in this stage');
      if (row.automation.status === 'PENDING') errors.push(`Traceability ${row.requirementId}|${row.testCaseId}: automation status is still PENDING`);
      else if (cov && cov.status !== row.automation.status) errors.push(`Traceability ${row.requirementId}|${row.testCaseId}: ${row.automation.status} differs from coverage ${cov.status}`);
    }
  }

  if (handoff && handoff.fromAgent !== 'automation-generation-agent') errors.push('agent-handoff: fromAgent must be automation-generation-agent');

  // The stage itself must have completed: a failed patch verification (or any other stage failure) leaves handoff BLOCKED /
  // stage-run FAILED, and that must stop execution even if the remaining files look well-formed.
  if (handoff && handoff.status === 'BLOCKED') errors.push(`automation stage did not complete (handoff BLOCKED)${handoff.blockers && handoff.blockers[0] ? `: ${String(handoff.blockers[0]).slice(0, 200)}` : ''}`);
  const stageRunFile = path.join(dir, 'stage-run.json');
  if (fs.existsSync(stageRunFile)) {
    const stageRun = readJson(stageRunFile);
    if (stageRun.status && stageRun.status !== 'OK') errors.push(`automation stage ended with status ${stageRun.status}${stageRun.reason ? `: ${String(stageRun.reason).slice(0, 200)}` : ''}`);
  }
  // The decision, the declared files and the exported patch must agree, and the patch must pass verification.
  if (result) {
    const patchFile = path.join(dir, 'automation.patch');
    const patchBody = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
    const codeChange = ['EXTENDED_EXISTING', 'NEW_AUTOMATION'].includes(result.decision);
    if (codeChange && patchBody.trim().length === 0) errors.push(`decision ${result.decision} but no automation patch was exported (patch missing, empty or rejected)`);
    if (result.decision === 'NO_CHANGES_EXISTING_COVERAGE' && patchBody.trim().length > 0) errors.push('decision NO_CHANGES_EXISTING_COVERAGE but a non-empty automation patch exists');
    if (patchBody.trim().length > 0) {
      const verdict = verifyPatch({ patchFile, allowedPrefixes: runContext?.writablePaths || ['features/', 'pages/', 'step_definitions/', 'utils/'] });
      for (const problem of verdict.problems.slice(0, 5)) errors.push(`automation patch verification failed: ${problem}`);
      for (const f of result.filesChanged) if (!verdict.files.includes(f.path)) errors.push(`filesChanged lists ${f.path}, which is not in the automation patch`);
      // Authorisation: a read-only issue is never expanded into state-changing automation. Operations come from the issue's
      // testing scope (authorizedOperations); anything the patch adds beyond them is rejected.
      if (Array.isArray(runContext?.authorizedOperations)) {
        const added = {};
        for (const m of stateChangingMethods(patchBody)) (added[m.operation] = added[m.operation] || []).push(`${m.name}()`);
        for (const [operation, names] of Object.entries(added)) {
          if (!runContext.authorizedOperations.includes(operation)) errors.push(`automation patch adds ${operation} operation(s) ${[...new Set(names)].slice(0, 3).join(', ')}, but the issue authorises only: ${runContext.authorizedOperations.join(', ')}`);
        }
      }
    }
  }
  scanText(dir, errors, secretValues);
  return { errors, warnings, data: { result, matrix } };
}

/** Validates the review stage output. */
function validateReviewStage({ dir, manualDir, runContext, secretValues = [], integrity = null }) {
  const errors = [];
  const warnings = [];
  const review = loadValidated(dir, 'review-result.json', errors);
  const handoff = loadValidated(dir, 'agent-handoff.json', errors);
  const requirements = loadValidated(manualDir, 'requirements.json', []);

  for (const [name, parsed] of [['review-result.json', review], ['agent-handoff.json', handoff]]) {
    if (parsed && runContext && !metaMatches(parsed, runContext)) errors.push(`${name}: meta does not match the run context`);
  }
  if (review) {
    const checkIds = new Set(review.checks.map((c) => c.id));
    for (const id of ['REQUIREMENT_COVERAGE', 'MANUAL_EXECUTION_EVIDENCE', 'TRACEABILITY', 'SKILL_COMPLIANCE', 'SECURITY_COMPLIANCE', 'ARTIFACT_INTEGRITY']) {
      if (!checkIds.has(id)) errors.push(`review-result: mandatory check ${id} is missing`);
    }
    if (requirements) {
      const covered = new Set(review.requirementCoverage.map((r) => r.requirementId));
      for (const req of requirements.requirements) if (!covered.has(req.id)) errors.push(`review-result: requirement ${req.id} was not assessed`);
    }
    const blocking = review.findings.filter((f) => ['BLOCKER', 'HIGH'].includes(f.severity) && !f.preExisting && f.kind !== 'APPLICATION_DEFECT');
    if (review.status === 'APPROVED' && (blocking.length > 0 || review.checks.some((c) => c.result === 'FAIL'))) {
      errors.push('review-result: APPROVED is inconsistent with failing checks or new BLOCKER/HIGH findings');
    }
    // The ARTIFACT_INTEGRITY check is a fact established by the trusted pipeline (integrity-verification.json): the reviewer
    // cannot run the validators, so its entry must equal the trusted result, whatever the reviewer believes.
    if (integrity) {
      const entry = review.checks.find((c) => c.id === 'ARTIFACT_INTEGRITY');
      if (entry && entry.result !== integrity.overall) errors.push(`review-result: ARTIFACT_INTEGRITY is ${entry.result} but the trusted integrity verification is ${integrity.overall}`);
      if (integrity.overall !== 'PASS' && review.status === 'APPROVED') errors.push('review-result: APPROVED although the trusted integrity verification failed');
    }
    if (review.status === 'CHANGES_REQUIRED') {
      const reasons = review.findings.filter((f) => f.kind !== 'APPLICATION_DEFECT' && !f.preExisting);
      if (reasons.length === 0) errors.push('review-result: CHANGES_REQUIRED needs at least one new, non-application-defect finding (a genuine application defect is not an automation-quality failure)');
    }
  }
  if (handoff && handoff.fromAgent !== 'review-agent') errors.push('agent-handoff: fromAgent must be review-agent');
  scanText(dir, errors, secretValues);
  return { errors, warnings, data: { review } };
}

module.exports = { validateAutomationStage, validateReviewStage };
