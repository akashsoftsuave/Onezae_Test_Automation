'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { findSensitive } = require('./sanitize');
const { listFiles, toPosix } = require('./util');

/**
 * Locates sensitive content WITHOUT ever returning it. A finding is
 *   { file, path, category, secretName? }
 * where `path` is a JSON path ("$.testCases[2].testData[0].value"), "line N" or "(structure)".
 * `category` is the detection rule (email, phone, jwt, bearer, auth-header, storage-state,
 * configured-secret, ...). `secretName` is the NAME of the configured secret that matched, never its value.
 * Used by the pre-upload quarantine report, the local artifact gate and the offline diagnosis script.
 */

const TEXT_EXTENSIONS = new Set(['.json', '.md', '.txt', '.yml', '.yaml', '.jsonl', '.log', '.feature']);

function toFinding(file, where, finding) {
  return { file, path: where, category: finding.type, ...(finding.secretName ? { secretName: finding.secretName } : {}) };
}

function scanString(text, where, file, opts, out) {
  for (const finding of findSensitive(text, opts)) out.push(toFinding(file, where, finding));
}

/** One JSON-path format for scanning, for diagnostics and for the correction audit. */
function childPath(where, key) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${where}.${key}` : `${where}["${key.replace(/[^\w-]/g, '_')}"]`;
}

/** Every leaf of a JSON value as Map(path -> serialised primitive). Proves WHICH fields a correction touched. */
function leafMap(value, where = '$', out = new Map()) {
  if (Array.isArray(value)) value.forEach((item, i) => leafMap(item, `${where}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) leafMap(item, childPath(where, key), out);
  else out.set(where, JSON.stringify(value));
  return out;
}

function scanJsonValue(value, where, file, opts, out) {
  if (typeof value === 'string') scanString(value, where, file, opts, out);
  else if (typeof value === 'number') scanString(String(value), where, file, opts, out); // the quarantine redacts raw text, numbers included
  else if (Array.isArray(value)) value.forEach((item, i) => scanJsonValue(item, `${where}[${i}]`, file, opts, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      scanString(key, `${where}.<key>`, file, opts, out); // a sensitive value used as a property name
      scanJsonValue(item, childPath(where, key), file, opts, out);
    }
  }
}

/** Scans one file's text. `file` is only a label. */
function scanFileText(text, file, opts = {}) {
  const out = [];
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    try {
      scanJsonValue(JSON.parse(text.replace(/^﻿/, '')), '$', file, opts, out);
      return out;
    } catch { /* not parseable: fall through to a line scan */ }
  }
  text.split(/\r?\n/).forEach((line, i) => {
    if (ext === '.jsonl' && line.trim()) {
      try { scanJsonValue(JSON.parse(line), `line ${i + 1}:$`, file, opts, out); return; } catch { /* plain line scan */ }
    }
    scanString(line, `line ${i + 1}`, file, opts, out);
  });
  // Multi-line constructs (private-key headers, storage-state structure) can span lines.
  if (out.length === 0) scanString(text, '(structure)', file, opts, out);
  return out;
}

/**
 * Scans every text file below `dir`. `skip` is a list of relative paths to ignore (e.g. the quarantine report).
 */
function scanDirectory(dir, { secrets = [], skip = ['sanitization-report.json'], extensions = TEXT_EXTENSIONS } = {}) {
  const findings = [];
  if (!fs.existsSync(dir)) return findings;
  for (const file of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    if (skip.includes(rel) || !extensions.has(path.extname(file).toLowerCase())) continue;
    findings.push(...scanFileText(fs.readFileSync(file, 'utf8'), rel, { secretValues: secrets }));
  }
  return findings;
}

/** Collapses duplicates so reports and diagnostics stay short: one entry per file + path + category. */
function uniqueFindings(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.file}|${f.path}|${f.category}|${f.secretName || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** "email at $.testCases[0].steps[1]" — safe to log, to put in a PR comment or to hand to a correction session. */
function describeFinding(f) {
  return `${f.category}${f.secretName ? ` (${f.secretName})` : ''} at ${f.path}`;
}

module.exports = { scanFileText, scanDirectory, uniqueFindings, describeFinding, childPath, leafMap, TEXT_EXTENSIONS };
