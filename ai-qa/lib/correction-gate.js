'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { listFiles, toPosix, REPO_ROOT } = require('./util');

/**
 * Deterministic checks on what a review-driven correction session changed. The correction agent is a model working from
 * a reviewer's opinion, so the pipeline - not the model - proves that it only improved the automation:
 *
 *   scope        only automation source files changed; no automation file was deleted; nothing was left empty
 *   protected    the manual evidence, issue context, review verdicts, trusted integrity results and the generation artifacts
 *                are byte-identical to before the session
 *   quality      no assertion was removed (a changed file keeps at least as many assertions), no scenario or step was
 *                dropped, nothing was skipped/ignored/swallowed (skip markers, empty catch handlers)
 *
 * What it cannot prove is that a replaced assertion is as strong as the old one; the independent re-review reads the real
 * code and the new execution evidence for that. Both layers are required for delivery.
 */

const KEEP_FILE = '.gitkeep';

const ASSERTION = /\b(?:expect|assert)\b\s*[.(]|\.(?:toBe\w*|toHave\w*|toContain\w*|toMatch\w*|toEqual\w*|toStrictEqual|toThrow\w*|rejects|resolves)\b|\bshould\b/;
const SKIP_MARKERS = /\.(?:skip|fixme)\b|\bx(?:it|describe)\s*\(|@(?:skip|ignore|wip|manual|pending)\b|\bpending\s*\(/i;
const SWALLOWED = /\.catch\s*\(\s*\(\s*\)\s*=>\s*(?:\{\s*\}|null|undefined|false|true)\s*\)|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\|\|\s*true\b|\bexpect\.soft\b/;
const SCENARIO = /^\s*(?:Scenario(?: Outline| Template)?|Example):/;
const GHERKIN_ASSERTION_STEP = /^\s*(?:Then|And|But)\s/;
const TAG_LINE = /^\s*@/;

const count = (lines, re) => lines.filter((l) => re.test(l)).length;
const linesOf = (text) => String(text).split(/\r?\n/);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** { 'pages/X.js' -> content } for every automation source file (placeholders excluded). */
function snapshotAutomation(repoRoot, prefixes) {
  const snapshot = new Map();
  for (const prefix of prefixes) {
    for (const file of listFiles(path.join(repoRoot, prefix))) {
      const rel = toPosix(path.relative(repoRoot, file));
      if (path.basename(rel) !== KEEP_FILE) snapshot.set(rel, fs.readFileSync(file, 'utf8'));
    }
  }
  return snapshot;
}

/** { relative path -> sha256 } for every file under the given directories of ai-qa-out (the trusted/protected evidence). */
function hashProtected(outRoot, dirs) {
  const hashes = {};
  for (const dir of dirs) {
    for (const file of listFiles(path.join(outRoot, dir))) hashes[toPosix(path.relative(outRoot, file))] = sha256(fs.readFileSync(file));
  }
  return hashes;
}

function verifyCorrection({ before, after, protectedBefore = {}, protectedAfter = {} }) {
  const problems = [];
  const notes = [];
  const removed = [...before.keys()].filter((f) => !after.has(f));
  const added = [...after.keys()].filter((f) => !before.has(f));
  const changed = [...after.keys()].filter((f) => before.has(f) && before.get(f) !== after.get(f));

  for (const f of removed) problems.push(`${f}: an automation file was deleted`);
  for (const f of [...added, ...changed]) if (after.get(f).trim().length === 0) problems.push(`${f}: the file was emptied`);

  const drift = [...new Set([...Object.keys(protectedBefore), ...Object.keys(protectedAfter)])].filter((f) => protectedBefore[f] !== protectedAfter[f]);
  for (const f of drift.slice(0, 10)) problems.push(`${f}: protected evidence was modified (manual evidence, issue context, review verdicts and trusted results are read-only)`);

  for (const f of changed) {
    const b = linesOf(before.get(f));
    const a = linesOf(after.get(f));
    if (f.endsWith('.feature')) {
      if (count(a, SCENARIO) < count(b, SCENARIO)) problems.push(`${f}: a scenario was removed`);
      if (count(a, GHERKIN_ASSERTION_STEP) < count(b, GHERKIN_ASSERTION_STEP)) problems.push(`${f}: Then/And/But steps were removed (expected results must not be reduced)`);
      const tags = (lines) => new Set(lines.filter((l) => TAG_LINE.test(l)).flatMap((l) => l.trim().split(/\s+/)));
      const afterTags = tags(a);
      for (const tag of tags(b)) if (!afterTags.has(tag)) problems.push(`${f}: tag ${tag} was removed (scenario contracts must be preserved)`);
    } else if (/\.(?:c|m)?js$/.test(f)) {
      if (count(a, ASSERTION) < count(b, ASSERTION)) problems.push(`${f}: assertions were removed (${count(b, ASSERTION)} -> ${count(a, ASSERTION)}); a correction may only add or strengthen assertions`);
    }
    if (count(a, SKIP_MARKERS) > count(b, SKIP_MARKERS)) problems.push(`${f}: a skip/ignore/pending marker was added`);
    if (count(a, SWALLOWED) > count(b, SWALLOWED)) problems.push(`${f}: failures are being swallowed (empty catch handler, always-true fallback or soft assertion)`);
    const replaced = b.filter((l) => ASSERTION.test(l) && !a.includes(l)).length;
    if (replaced > 0) notes.push(`${f}: ${replaced} assertion line(s) were rewritten; the independent re-review must confirm they are not weaker`);
  }
  for (const f of added) {
    if (SKIP_MARKERS.test(after.get(f))) problems.push(`${f}: a skip/ignore/pending marker was added`);
  }
  return { ok: problems.length === 0, drift, empty: changed.length === 0 && added.length === 0 && removed.length === 0, changed, added, removed, problems, notes };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function guardLocal(repoRoot) {
  if (path.resolve(repoRoot) === REPO_ROOT && process.env.GITHUB_ACTIONS !== 'true' && process.env.AI_QA_ALLOW_LOCAL_PATCH !== 'true') {
    throw new Error('restoring the working tree is refused in a local checkout (set AI_QA_ALLOW_LOCAL_PATCH=true to override)');
  }
}

/**
 * Puts the automation source back exactly as `snapshot` and reverts every change outside the writable areas (a rejected
 * correction must leave nothing behind). Only ever runs on an ephemeral CI runner or a scratch repository.
 */
function restoreAutomation({ repoRoot, snapshot, prefixes, ignoredPrefixes = DEFAULT_IGNORED }) {
  guardLocal(repoRoot);
  for (const prefix of prefixes) {
    for (const file of listFiles(path.join(repoRoot, prefix))) {
      const rel = toPosix(path.relative(repoRoot, file));
      if (path.basename(rel) !== KEEP_FILE && !snapshot.has(rel)) fs.rmSync(file, { force: true });
    }
  }
  for (const [rel, text] of snapshot) {
    fs.mkdirSync(path.dirname(path.join(repoRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, rel), text, 'utf8');
  }
  revertOutsideChanges({ repoRoot, prefixes, ignoredPrefixes });
}

const DEFAULT_IGNORED = ['ai-qa-out/', 'reports/', 'screenshots/', 'videos/', 'test-results/', 'node_modules/'];

/** Changes outside the writable automation areas (protected framework, workflows, configuration...). Read-only. */
function listOutsideChanges({ repoRoot, prefixes, ignoredPrefixes = DEFAULT_IGNORED }) {
  const out = [];
  for (const line of git(['status', '--porcelain=v1', '-uall'], repoRoot).split(/\r?\n/).filter(Boolean)) {
    const file = line.slice(3).replace(/^"|"$/g, '');
    if (prefixes.some((p) => file.startsWith(p)) || ignoredPrefixes.some((p) => file.startsWith(p))) continue;
    out.push({ file, untracked: line.startsWith('??') });
  }
  return out;
}

/** Reverts tracked changes and removes untracked files outside the writable areas. Returns the paths it touched. */
function revertOutsideChanges({ repoRoot, prefixes, ignoredPrefixes = DEFAULT_IGNORED }) {
  guardLocal(repoRoot);
  const touched = [];
  for (const { file, untracked } of listOutsideChanges({ repoRoot, prefixes, ignoredPrefixes })) {
    if (untracked) fs.rmSync(path.join(repoRoot, file), { recursive: true, force: true });
    else git(['checkout', '--', file], repoRoot);
    touched.push(file);
  }
  return touched;
}

module.exports = { snapshotAutomation, hashProtected, verifyCorrection, restoreAutomation, revertOutsideChanges, listOutsideChanges, ASSERTION, SKIP_MARKERS, SWALLOWED };
