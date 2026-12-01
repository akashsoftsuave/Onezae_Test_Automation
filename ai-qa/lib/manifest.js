'use strict';

const path = require('node:path');
const { listFiles, sha256File, toPosix } = require('./util');
const fs = require('node:fs');

function kindOf(rel) {
  const ext = path.extname(rel).toLowerCase();
  if (rel.endsWith('browser-audit.jsonl')) return 'audit';
  if (ext === '.png') return 'screenshot';
  if (rel.startsWith('snapshots/')) return 'snapshot';
  if (ext === '.json') return 'json';
  if (ext === '.md') return 'markdown';
  if (ext === '.patch') return 'patch';
  if (ext === '.log') return 'log';
  if (['.html', '.js'].includes(ext)) return 'report';
  return 'other';
}

/** The manifest is produced by the pipeline (never the agent) so hashes are trustworthy. */
function buildManifest({ dir, stage, meta, validation }) {
  // Lazy: schemas.js needs ajv, and verifyManifest (used by the dependency-free publish job) must not.
  const { ARTIFACT_SCHEMAS } = require('./schemas');
  const files = listFiles(dir)
    .map((file) => toPosix(path.relative(dir, file)))
    .filter((rel) => rel !== 'artifact-manifest.json')
    .map((rel) => ({
      path: rel,
      sha256: sha256File(path.join(dir, rel)),
      bytes: fs.statSync(path.join(dir, rel)).size,
      kind: kindOf(rel),
      ...(ARTIFACT_SCHEMAS[rel] ? { schema: `${ARTIFACT_SCHEMAS[rel]}.schema.json` } : {})
    }));
  return { meta, stage, generatedAt: new Date().toISOString(), files, validation };
}

/** Re-hashes files against a manifest (used by downstream jobs to detect tampering/corruption). */
function verifyManifest({ dir, manifest }) {
  const problems = [];
  for (const entry of manifest.files) {
    const full = path.join(dir, entry.path);
    if (!fs.existsSync(full)) problems.push(`missing: ${entry.path}`);
    else if (sha256File(full) !== entry.sha256) problems.push(`hash mismatch: ${entry.path}`);
  }
  const known = new Set(manifest.files.map((f) => f.path));
  for (const file of listFiles(dir)) {
    const rel = toPosix(path.relative(dir, file));
    if (rel !== 'artifact-manifest.json' && !known.has(rel)) problems.push(`unlisted file: ${rel}`);
  }
  return problems;
}

module.exports = { buildManifest, verifyManifest };
