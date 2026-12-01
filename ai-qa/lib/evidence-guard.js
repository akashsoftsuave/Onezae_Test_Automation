'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sanitizeDirectory } = require('./quarantine');

/**
 * Raw execution evidence must not be readable by a Claude session.
 *
 * Scoped executions run with the QA credentials, and Cucumber/Playwright write RAW output: the JSON/HTML reports, failure
 * screenshots and videos (a typed identity can be visible in them). The existing sanitiser (quarantine.js) redacts and drops that
 * kind of file, but it only ran at the END of a job, i.e. after the correction and review sessions of the same job had
 * already been able to `Read` it. This guard runs it BEFORE every session that follows an execution:
 *
 *   - the root scratch directories (reports/, screenshots/, videos/, test-results/ and the configured SCREENSHOT_PATH / VIDEO_PATH
 *     when they are inside the checkout) are deleted: nothing downstream needs them, the evidence was copied into ai-qa-out/ first;
 *   - the given evidence directories are sanitised in place with the real secret values (redaction, and removal of forbidden
 *     files such as videos, traces, HAR files and storage state).
 *
 * It never throws for a missing directory and never prints a value.
 */

const SCRATCH = ['reports', 'screenshots', 'videos', 'test-results'];

function protectEvidence({ repoRoot, dirs = [], secretValues = [], env = process.env }) {
  const removed = [];
  const candidates = new Set(SCRATCH.map((d) => path.join(repoRoot, d)));
  for (const name of ['SCREENSHOT_PATH', 'VIDEO_PATH']) {
    if (env[name]) candidates.add(path.resolve(repoRoot, env[name]));
  }
  for (const dir of candidates) {
    const inside = path.relative(repoRoot, dir);
    // Only ever delete inside the checkout, and never the checkout itself or a source directory.
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    if (/^(?:features|pages|step_definitions|utils|support|ai-qa|ai-qa-out|\.github|\.claude)([\\/]|$)/.test(inside)) continue;
    if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); removed.push(inside.split(path.sep).join('/')); }
  }
  const sanitised = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const report = sanitizeDirectory({ dir, secretValues });
    sanitised.push({ dir: path.relative(repoRoot, dir).split(path.sep).join('/'), redacted: report.redactedFiles.length, removed: report.removedFiles.length });
  }
  return { removed, sanitised };
}

module.exports = { protectEvidence, SCRATCH };
