#!/usr/bin/env node
'use strict';

/** node ai-qa/scripts/sanitize-dir.js --dir ai-qa-out/manual   (run with `if: always()` before every artifact upload) */

const path = require('node:path');
const { sanitizeDirectory } = require('../lib/quarantine');
const { configuredSecrets } = require('../lib/run-context');
const { parseArgs, REPO_ROOT } = require('../lib/util');

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(REPO_ROOT, args.dir);
if (path.relative(path.join(REPO_ROOT, 'ai-qa-out'), dir).startsWith('..')) {
  console.error('sanitize-dir only operates inside ai-qa-out/');
  process.exit(2);
}
const report = sanitizeDirectory({ dir, secretValues: configuredSecrets() });
console.log(`sanitised ${path.relative(REPO_ROOT, dir)}: ${report.redactedFiles.length} file(s) redacted, ${report.removedFiles.length} file(s) removed`);
// Safe diagnostics only: file, JSON path and detection category. Never the value.
for (const f of (report.findings || []).slice(0, 25)) console.log(`  - ${f.file}: ${f.category}${f.secretName ? ` (${f.secretName})` : ''} at ${f.path}`);
