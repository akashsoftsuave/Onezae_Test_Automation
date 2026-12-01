'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ARTIFACT_SCHEMAS, validate } = require('./schemas');
const { findSensitive } = require('./sanitize');
const { listFiles, readJson, toPosix, REPO_ROOT } = require('./util');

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
  scanText(dir, errors, secretValues);
  return { errors, warnings, data: { result, matrix } };
}

/** Validates the review stage output. */
function validateReviewStage({ dir, manualDir, runContext, secretValues = [] }) {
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
