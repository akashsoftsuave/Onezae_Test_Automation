'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT, readJson } = require('./util');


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
    writablePaths: readJson(path.join(root, 'ai-qa', 'config', 'modules.json')).writablePaths,
    issue: issue.issue,
    references: issue.references
  };
}

/** Secret values the pipeline knows about: used to scan every outgoing artifact. */
function configuredSecretValues(env = process.env) {
  return ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']
    .map((name) => env[name])
    .filter((value) => typeof value === 'string' && value.length >= 4);
}

module.exports = { OUT_ROOT, outPath, loadRunContext, configuredSecretValues };
