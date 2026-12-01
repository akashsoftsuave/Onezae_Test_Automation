#!/usr/bin/env node
'use strict';

/**
 * Explains why a manual-artifact set was redacted, from a DOWNLOADED artifact directory. Read-only; prints
 * file, JSON path, detection category and verdict - never a value (the originals are not in the artifact anyway).
 *
 *   gh run download <run-id> -n ai-qa-manual-raw -D <temp-dir>      (the directory is git-ignored: use ai-qa-out/diagnose)
 *   node ai-qa/scripts/diagnose-redaction.js --dir ai-qa-out/diagnose
 */

const path = require('node:path');
const { diagnoseRedactions } = require('../lib/redaction-diagnosis');
const { describeFinding } = require('../lib/artifact-scan');
const { parseArgs, REPO_ROOT } = require('../lib/util');

const args = parseArgs(process.argv.slice(2));
if (!args.dir) {
  console.error('usage: node ai-qa/scripts/diagnose-redaction.js --dir <downloaded artifact directory>');
  process.exit(2);
}
const dir = path.resolve(REPO_ROOT, args.dir);
const { rows, recorded, limitations, redactedFiles } = diagnoseRedactions(dir);

console.log(`Redacted files reported by the quarantine step: ${redactedFiles.length ? redactedFiles.join(', ') : '(none recorded)'}`);
if (recorded.length) {
  console.log('\nRecorded detections (exact rule and field, written by the quarantine step):');
  for (const f of recorded) console.log(`  - ${f.file}: ${describeFinding(f)}`);
}
console.log('\nReconstructed from redaction markers:');
if (rows.length === 0) console.log('  (no redaction markers found)');
for (const r of rows) console.log(`  - ${r.file}  ${r.path}  [${r.category} x${r.count}]  ${r.verdict}: ${r.meaning}`);
if (limitations.length) {
  console.log('\nLimitations:');
  for (const l of limitations) console.log(`  - ${l}`);
}
console.log('\nOriginal values are not recoverable from sanitized artifacts, and this tool never attempts to.');
