#!/usr/bin/env node
'use strict';

/** Re-hashes a downloaded artifact directory against its artifact-manifest.json (tamper/corruption check). */

const fs = require('node:fs');
const path = require('node:path');
const { verifyManifest } = require('../lib/manifest');
const { validate } = require('../lib/schemas');
const { parseArgs, readJson, REPO_ROOT } = require('../lib/util');

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(REPO_ROOT, args.dir);
const file = path.join(dir, 'artifact-manifest.json');
if (!fs.existsSync(file)) {
  console.log('ERROR artifact-manifest.json is missing');
  process.exit(1);
}
const manifest = readJson(file);
const verdict = validate('artifact-manifest', manifest);
const problems = [...verdict.errors.map((e) => `manifest: ${e}`), ...(verdict.valid ? verifyManifest({ dir, manifest }) : [])];
if (verdict.valid && !manifest.validation.passed) problems.push('the manifest records a FAILED validation');
for (const p of problems) console.log(`ERROR ${p}`);
console.log(`manifest: ${problems.length === 0 ? 'OK' : 'REJECTED'} (${manifest.files?.length ?? 0} file(s))`);
process.exit(problems.length === 0 ? 0 : 1);
