#!/usr/bin/env node
'use strict';

/** node ai-qa/scripts/patch-cli.js verify --patch <file>  — exits 1 when the patch breaks policy. */

const path = require('node:path');
const { verifyPatch } = require('../lib/patch-tools');
const { parseArgs, readJson, REPO_ROOT } = require('../lib/util');

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
if (command !== 'verify' || !args.patch) {
  console.error('usage: patch-cli.js verify --patch <file>');
  process.exit(2);
}
const modules = readJson(path.join(REPO_ROOT, 'ai-qa', 'config', 'modules.json'));
const verdict = verifyPatch({ patchFile: path.resolve(args.patch), allowedPrefixes: modules.writablePaths });
for (const problem of verdict.problems) console.log(`ERROR ${problem}`);
console.log(`patch: ${verdict.problems.length === 0 ? 'OK' : 'REJECTED'} (${verdict.files.length} file(s))`);
process.exitCode = verdict.problems.length === 0 ? 0 : 1;
