'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { redactText, findSensitive } = require('./sanitize');
const { scanFileText, uniqueFindings } = require('./artifact-scan');
const { listFiles, toPosix } = require('./util');

/**
 * Last line of defence BEFORE anything is uploaded to GitHub Actions artifact storage (which anyone with
 * repository read access can download). It runs `if: always()`, so even a crashed or hostile stage is covered:
 *  - text artifacts are redacted in place (configured secret values, tokens, auth headers, e-mail, phone);
 *  - forbidden/unknown binary artifacts (video, trace, HAR, archives, storage state, keys) are removed;
 *  - a patch is never rewritten: if it contains sensitive content it is removed instead;
 *  - a `sanitization-report.json` records WHICH files were touched and, per file, the JSON path and the DETECTION
 *    CATEGORY of every finding (never the values; configured secrets are identified by variable NAME only).
 * The manual-artifact validator treats any redaction/removal as a failed validation: the agent leaked.
 */

const FULL_REDACTION = new Set(['.json', '.md', '.txt', '.yml', '.yaml', '.jsonl', '.log', '.feature']);
const SECRETS_ONLY = new Set(['.html', '.js', '.css', '.map']); // report bundles: no e-mail/phone heuristics (would corrupt code)
const KEEP_BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.eot']); // report assets
const FORBIDDEN_NAME = /(storage[-_]?state|\.auth|cookies?\.|\.env($|\.)|id_rsa|\.pem$|\.key$|\.pfx$|\.p12$)/i;
const FORBIDDEN_EXT = new Set(['.zip', '.gz', '.tgz', '.webm', '.mp4', '.har', '.trace', '.sqlite', '.db', '.pem', '.key', '.pfx', '.p12']);

function sanitizeDirectory({ dir, secretValues = [] }) {
  const redactedFiles = [];
  const removedFiles = [];
  const findings = [];
  if (!fs.existsSync(dir)) return { redactedFiles, removedFiles };

  for (const file of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    if (rel === 'sanitization-report.json') continue;
    const ext = path.extname(file).toLowerCase();
    const remove = (reason) => { fs.rmSync(file, { force: true }); removedFiles.push(rel); findings.push({ file: rel, path: '(file)', category: reason }); };

    if (FORBIDDEN_NAME.test(path.basename(file)) || FORBIDDEN_EXT.has(ext)) { remove(FORBIDDEN_EXT.has(ext) ? `forbidden-extension:${ext}` : 'forbidden-file-name'); continue; }
    if (KEEP_BINARY.has(ext)) continue;
    if (ext === '.patch') {
      if (findSensitive(fs.readFileSync(file, 'utf8'), { secretValues, checkEmails: false, checkPhones: false }).length > 0) remove('patch-contains-sensitive-content');
      continue;
    }
    if (FULL_REDACTION.has(ext) || SECRETS_ONLY.has(ext)) {
      const before = fs.readFileSync(file, 'utf8');
      const after = redactText(before, { secretValues, redactEmails: FULL_REDACTION.has(ext), redactPhones: FULL_REDACTION.has(ext) });
      if (after !== before) {
        const located = scanFileText(before, rel, { secretValues, checkEmails: FULL_REDACTION.has(ext), checkPhones: FULL_REDACTION.has(ext) });
        // A change that no rule can be attributed to is still reported, so it can never be silent.
        findings.push(...(located.length > 0 ? located : [{ file: rel, path: '(unlocated)', category: 'unclassified-redaction' }]));
        fs.writeFileSync(file, after, 'utf8');
        redactedFiles.push(rel);
      }
      continue;
    }
    remove('unknown-file-type'); // unknown file type: not uploadable
  }

  const report = { redactedFiles, removedFiles, findings: uniqueFindings(findings), note: 'File names, JSON paths and detection categories only; values are never recorded.' };
  fs.writeFileSync(path.join(dir, 'sanitization-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

module.exports = { sanitizeDirectory };
