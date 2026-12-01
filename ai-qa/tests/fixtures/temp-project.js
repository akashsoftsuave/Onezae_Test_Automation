'use strict';

/**
 * Creates an isolated copy of the project (scripts, framework, features, pages, steps, utils) in a
 * temporary git repository, with node_modules linked to the real one. End-to-end tests run the REAL
 * pipeline scripts and the REAL Cucumber suite there, so a developer's reports/, screenshots/,
 * videos/ and uncommitted work are never touched.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { REPO_ROOT } = require('../../lib/util');

const COPY = ['ai-qa', 'features', 'pages', 'step_definitions', 'utils', 'support', '.claude', '.github/skills', '.github/scripts', '.github/instructions', '.github/copilot-instructions.md', '.github/instruction.md'];
const FILES = ['package.json', 'package-lock.json', 'cucumber.js', 'CLAUDE.md', '.gitignore'];

function copyEntry(rel, dest) {
  const from = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
  fs.cpSync(from, path.join(dest, rel), {
    recursive: true,
    filter: (src) => !/[\\/](ai-qa-out|examples)([\\/]|$)/.test(src) && !/\.claude[\\/]settings(\.local)?\.json$/.test(src)
  });
}

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-proj-'));
  for (const rel of COPY) copyEntry(rel, dir);
  for (const rel of FILES) copyEntry(rel, dir);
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

module.exports = { makeTempProject };
