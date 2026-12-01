'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMA_DIR = path.resolve(__dirname, '..', 'schemas');

/** Artifact file name -> schema name (the schema file is `<name>.schema.json`). */
const ARTIFACT_SCHEMAS = {
  'requirements.json': 'requirements',
  'manual-test-cases.json': 'manual-test-cases',
  'manual-execution-results.json': 'manual-execution-results',
  'browser-observations.json': 'browser-observations',
  'locator-catalog.json': 'locator-catalog',
  'defects.json': 'defects',
  'traceability-matrix.json': 'traceability-matrix',
  'agent-handoff.json': 'agent-handoff',
  'artifact-manifest.json': 'artifact-manifest',
  'automation-result.json': 'automation-result',
  'execution-summary.json': 'execution-summary',
  'review-result.json': 'review-result',
  'integrity-verification.json': 'integrity-verification',
  'review-loop-summary.json': 'review-loop-summary',
  'preflight-report.json': 'preflight-report'
};

let ajvInstance;

function getAjv() {
  if (ajvInstance) return ajvInstance;
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const file of fs.readdirSync(SCHEMA_DIR).filter((name) => name.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, file), 'utf8')));
  }
  ajvInstance = ajv;
  return ajv;
}

function schemaId(name) {
  return `https://onezae.local/ai-qa/schemas/${name}.schema.json`;
}

function loadSchema(name) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, `${name}.schema.json`), 'utf8'));
}

function validate(name, data) {
  const validator = getAjv().getSchema(schemaId(name));
  if (!validator) throw new Error(`Unknown schema: ${name}`);
  const valid = validator(data);
  const errors = (validator.errors || []).map((e) => `${e.instancePath || '/'} ${e.message}${e.params && e.params.allowedValues ? ` (${e.params.allowedValues.join('|')})` : ''}`);
  return { valid: Boolean(valid), errors: [...new Set(errors)].slice(0, 25) };
}

/**
 * Schema handed to `claude --json-schema` for an agent's final answer: the handoff schema
 * without `meta` (the pipeline stamps meta itself; the model never invents it).
 */
function handoffOutputSchema() {
  const schema = loadSchema('agent-handoff');
  const copy = JSON.parse(JSON.stringify(schema));
  delete copy.properties.meta;
  copy.required = copy.required.filter((key) => key !== 'meta');
  delete copy.$id;
  // Inline refs: the CLI receives a single self-contained document.
  const common = loadSchema('common');
  copy.$defs = common.$defs;
  const rewrite = (node) => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [key, value] of Object.entries(node)) {
        out[key] = key === '$ref' && typeof value === 'string' ? value.replace('common.schema.json#', '#') : rewrite(value);
      }
      return out;
    }
    return node;
  };
  return rewrite(copy);
}

module.exports = { ARTIFACT_SCHEMAS, validate, loadSchema, handoffOutputSchema, SCHEMA_DIR };
