'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REDACTED } = require('./sanitize');
const { childPath } = require('./artifact-scan');
const { listFiles, toPosix, readJson } = require('./util');

/**
 * Explains a REDACTED artifact directory (for example a downloaded `ai-qa-manual-raw`) without any access to the
 * original values: the sanitizer leaves a marker where it removed something, and the marker's kind says which
 * rule fired. Output: file, JSON path, detection category, verdict. Never the surrounding text.
 */

const MARKERS = [
  [REDACTED.secret, 'configured-secret', 'GENUINE', 'a configured secret value (QA_ADMIN_EMAIL / QA_ADMIN_PASSWORD / token) was written by the agent'],
  [REDACTED.token, 'token-pattern', 'GENUINE', 'a token/key pattern (API key, JWT, bearer, private key) was written by the agent'],
  [REDACTED.header, 'auth-header', 'GENUINE', 'an authorization/cookie header line was written by the agent'],
  [REDACTED.email, 'email', 'UNKNOWN', 'a non-reserved e-mail address: real account data, or realistic-looking test data that is not on a reserved domain'],
  [REDACTED.phone, 'phone', 'UNKNOWN', 'a phone-number-like value: real number, or an unrelated 10-digit value']
];

function walk(value, where, visit) {
  if (typeof value === 'string') visit(value, where);
  else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${where}[${i}]`, visit));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, childPath(where, key), visit);
}

function diagnoseRedactions(dir) {
  const rows = [];
  const limitations = [];
  const reportFile = path.join(dir, 'sanitization-report.json');
  let report = null;
  if (fs.existsSync(reportFile)) {
    try { report = readJson(reportFile); } catch { limitations.push('sanitization-report.json is not valid JSON'); }
  } else {
    limitations.push('sanitization-report.json is not present: the redacted-file list is reconstructed from markers only');
  }
  const recorded = report?.findings || [];
  if (report && !report.findings) limitations.push('this run predates detection provenance: the report lists file names only, so the rule and field are reconstructed from the redaction markers');

  for (const file of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    if (rel === 'sanitization-report.json' || !/\.(json|md|txt|jsonl)$/.test(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!MARKERS.some(([marker]) => text.includes(marker))) continue;
    const hit = (value, where) => {
      for (const [marker, category, verdict, meaning] of MARKERS) {
        const count = value.split(marker).length - 1;
        if (count > 0) rows.push({ file: rel, path: where, category, count, verdict, meaning });
      }
    };
    if (rel.endsWith('.json')) {
      try { walk(JSON.parse(text), '$', hit); continue; } catch { /* fall through to a line scan */ }
    }
    text.split(/\r?\n/).forEach((line, i) => hit(line, `line ${i + 1}`));
  }

  // Files the report says were redacted but whose markers cannot be found (e.g. the markers were already overwritten).
  for (const rel of report?.redactedFiles || []) {
    if (!rows.some((r) => r.file === rel)) limitations.push(`${rel}: reported as redacted but no marker was found; the field cannot be located`);
  }
  return { rows, recorded, limitations, redactedFiles: report?.redactedFiles || [] };
}

module.exports = { diagnoseRedactions };
