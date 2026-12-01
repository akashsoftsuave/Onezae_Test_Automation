'use strict';

/**
 * Creates an isolated copy of the project (scripts, framework, utils) in a temporary git repository, with node_modules
 * linked to the real one. End-to-end tests run the REAL pipeline scripts and the REAL Cucumber suite there, so a developer's
 * reports/, screenshots/, videos/ and uncommitted work are never touched.
 *
 * The application automation (features/, pages/, step_definitions/) is NEVER copied from the repository: the repository's
 * baseline may be empty (the clean POC branch) or hold generated automation, and the platform tests must not depend on either.
 * Instead the project starts from one of two explicit baselines:
 *   { baseline: true }   (default) a small synthetic login automation from ai-qa/tests/fixtures/app-baseline, standing in for
 *                        "the application already has automation" (mapping, extension, correction, execution tests);
 *   { baseline: false }  the empty baseline: features/, pages/ and step_definitions/ hold only .gitkeep, exactly like the clean
 *                        POC branch, for "generate automation from scratch" tests.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { REPO_ROOT } = require('../../lib/util');

const COPY = ['ai-qa', 'utils', 'support', '.claude', '.github/skills', '.github/scripts', '.github/instructions', '.github/copilot-instructions.md', '.github/instruction.md'];
const FILES = ['package.json', 'package-lock.json', 'cucumber.js', 'CLAUDE.md', '.gitignore'];
const AUTOMATION_DIRS = ['features', 'pages', 'step_definitions'];
const BASELINE_DIR = path.join(__dirname, 'app-baseline');

function copyEntry(rel, dest) {
  const from = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
  fs.cpSync(from, path.join(dest, rel), {
    recursive: true,
    filter: (src) => !/[\/](ai-qa-out|examples)([\/]|$)/.test(src) && !/\.claude[\/]settings(\.local)?\.json$/.test(src)
  });
}

/** An empty application automation baseline in `dir`: only .gitkeep placeholders. */
function installEmptyBaseline(dir) {
  for (const name of AUTOMATION_DIRS) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, '.gitkeep'), '');
  }
}

/** The synthetic stand-in automation (features + page object + steps) in `dir`, on top of an empty baseline. */
function installAppBaseline(dir) {
  installEmptyBaseline(dir);
  for (const name of AUTOMATION_DIRS) fs.cpSync(path.join(BASELINE_DIR, name), path.join(dir, name), { recursive: true });
}

function makeTempProject({ baseline = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-proj-'));
  for (const rel of COPY) copyEntry(rel, dir);
  for (const rel of FILES) copyEntry(rel, dir);
  (baseline ? installAppBaseline : installEmptyBaseline)(dir);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'qa@example.test');
  git('config', 'user.name', 'qa');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'baseline');
  return { dir, git, sha: git('rev-parse', 'HEAD').trim() };
}

module.exports = { makeTempProject, installAppBaseline, installEmptyBaseline, AUTOMATION_DIRS };
