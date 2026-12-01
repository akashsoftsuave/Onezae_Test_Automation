'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT, readJson } = require('./util');
const { approvedVariableNames } = require('../../support/syntheticData');


const OUT_ROOT = 'ai-qa-out';

function outPath(...parts) {
  return path.join(REPO_ROOT, OUT_ROOT, ...parts);
}

/** The run context is derived from the validated issue context; it is the single source of `meta`. */
function loadRunContext(root = REPO_ROOT) {
  const file = path.join(root, OUT_ROOT, 'issue', 'issue-context.json');
  if (!fs.existsSync(file)) throw new Error(`Run context not found: ${file} (download the issue-context artifact first)`);
  const issue = readJson(file);
  if (!issue.validation || issue.validation.valid !== true) throw new Error('Issue context did not pass validation');
  return {
    meta: issue.meta,
    limits: issue.limits,
    moduleConfig: issue.moduleConfig,
    // Fail closed: a context without the field (older run, hand-built fixture) authorises reading only.
    authorizedOperations: Array.isArray(issue.authorizedOperations) && issue.authorizedOperations.includes('read') ? issue.authorizedOperations : ['read'],
    writablePaths: readJson(path.join(root, 'ai-qa', 'config', 'modules.json')).writablePaths,
    issue: issue.issue,
    references: issue.references
  };
}

/** Names of the secrets the pipeline knows about. QA_RIDER_PHONE / QA_DRIVER_PHONE are optional approved test inputs. */
// The approved synthetic test-data variables (support/syntheticData.js) are treated as protected values too: wherever they
// are present in the environment, every outgoing log, report, summary and comment is scanned and redacted for them.
const SECRET_NAMES = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE', ...approvedVariableNames(), 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];

/** { name, value } pairs. The NAME may appear in diagnostics; the value never may. */
function configuredSecrets(env = process.env) {
  return SECRET_NAMES
    .map((name) => ({ name, value: env[name] }))
    .filter((entry) => typeof entry.value === 'string' && entry.value.length >= 4);
}

/** Secret values the pipeline knows about: used to scan every outgoing artifact. */
function configuredSecretValues(env = process.env) {
  return configuredSecrets(env).map((entry) => entry.value);
}

module.exports = { OUT_ROOT, outPath, loadRunContext, configuredSecretValues, configuredSecrets, SECRET_NAMES };
