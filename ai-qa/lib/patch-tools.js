'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { REPO_ROOT } = require('./util');
const { scanAddedLines } = require('./patch-gate');

/**
 * The agent never commits. Its working-tree changes are exported as a patch, and the patch is
 * verified (here, and again in the publishing job) before anything is applied or pushed.
 * Verification covers paths, file modes, deletions/renames/binaries AND the content of added lines
 * (see patch-gate.js).
 */

const MAX_PATCH_BYTES = 512 * 1024;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function isAllowedPath(file, allowedPrefixes) {
  return !file.includes('..') && !path.isAbsolute(file) && allowedPrefixes.some((p) => file.startsWith(p));
}

/** Stage allowed paths, refuse anything else, and write the patch. */
function collectPatch({ repoRoot = REPO_ROOT, allowedPrefixes, outFile, ignoredPrefixes = ['ai-qa-out/', 'reports/', 'screenshots/', 'videos/', 'test-results/', 'node_modules/'] }) {
  // Stages and un-stages files: only ever do that on an ephemeral CI runner (or a scratch repository),
  // never inside a developer's working tree.
  if (path.resolve(repoRoot) === REPO_ROOT && process.env.GITHUB_ACTIONS !== 'true' && process.env.AI_QA_ALLOW_LOCAL_PATCH !== 'true') {
    throw new Error('collectPatch refuses to run in a local working tree (set AI_QA_ALLOW_LOCAL_PATCH=true to override)');
  }
  const status = git(['status', '--porcelain=v1', '-uall'], repoRoot).split('\n').filter(Boolean);
  const outside = [];
  for (const line of status) {
    const file = line.slice(3).replace(/^"|"$/g, '');
    if (isAllowedPath(file, allowedPrefixes) || ignoredPrefixes.some((p) => file.startsWith(p))) continue;
    outside.push(file);
  }
  if (outside.length > 0) throw new Error(`Changes outside the writable areas: ${outside.slice(0, 10).join(', ')}`);

  const existing = allowedPrefixes.filter((prefix) => fs.existsSync(path.join(repoRoot, prefix)));
  if (existing.length > 0) git(['add', '-A', '--', ...existing], repoRoot);
  const nameStatus = git(['diff', '--cached', '--name-status', '--no-renames'], repoRoot).split('\n').filter(Boolean)
    .map((line) => ({ status: line[0], path: line.slice(1).trim() }));
  const deleted = nameStatus.filter((f) => f.status === 'D');
  if (deleted.length > 0) throw new Error(`Deleting files is not permitted: ${deleted.map((d) => d.path).join(', ')}`);
  const patch = git(['diff', '--cached', '--binary', '--no-color', '--no-renames'], repoRoot);
  git(['reset', '-q'], repoRoot); // leave the index clean; the patch is the deliverable
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, patch, 'utf8');
  return { files: nameStatus, bytes: Buffer.byteLength(patch), empty: patch.trim().length === 0 };
}

/** Static verification of a patch file; returns a list of problems. */
function verifyPatch({ patchFile, allowedPrefixes }) {
  const problems = [];
  if (!fs.existsSync(patchFile)) return { problems: ['patch file does not exist'], files: [] };
  const body = fs.readFileSync(patchFile, 'utf8');
  if (Buffer.byteLength(body) > MAX_PATCH_BYTES) problems.push(`patch exceeds ${MAX_PATCH_BYTES} bytes`);
  const files = [];
  for (const match of body.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    if (match[1] !== match[2]) problems.push(`rename/copy is not permitted: ${match[1]} -> ${match[2]}`);
    files.push(match[2]);
    if (!isAllowedPath(match[2], allowedPrefixes)) problems.push(`path outside the writable areas: ${match[2]}`);
  }
  if (/^deleted file mode/m.test(body)) problems.push('file deletion is not permitted');
  if (/^(?:new|old) mode 120000/m.test(body) || /^new file mode 120000/m.test(body)) problems.push('symbolic links are not permitted');
  if (/^(?:new file mode|new mode|old mode) 100755/m.test(body)) problems.push('executable files are not permitted');
  if (/^GIT binary patch/m.test(body) || /^Binary files /m.test(body)) problems.push('binary changes are not permitted');
  problems.push(...scanAddedLines(body));
  return { problems, files };
}

module.exports = { collectPatch, verifyPatch, scanAddedLines, isAllowedPath, MAX_PATCH_BYTES };
