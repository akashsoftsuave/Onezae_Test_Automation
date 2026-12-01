'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ARTIFACT_SCHEMAS, loadSchema } = require('./schemas');
const { readJson, writeJson } = require('./util');

/**
 * `meta` (issue number, run id, commit SHA, module, environment, schema version) is pipeline
 * metadata, not agent output. The pipeline stamps it so the model can never invent or drift it.
 */
function stampMeta(dir, meta) {
  const stamped = [];
  for (const [file, schemaName] of Object.entries(ARTIFACT_SCHEMAS)) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) continue;
    if (!loadSchema(schemaName).properties?.meta) continue;
    let parsed;
    try {
      parsed = readJson(full);
    } catch {
      continue; // validation reports the malformed file
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.meta = meta;
      writeJson(full, parsed);
      stamped.push(file);
    }
  }
  return stamped;
}

module.exports = { stampMeta };
