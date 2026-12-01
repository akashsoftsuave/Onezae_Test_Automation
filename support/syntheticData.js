'use strict';

/**
 * TRUSTED configuration interface for approved synthetic test data.
 *
 * Why this file exists: generated automation runs in a job that holds QA credentials, so the patch validator
 * (ai-qa/lib/patch-gate.js) forbids generated code from reading `process.env` wholesale or any variable outside a
 * short allow-list. Test data that a scenario genuinely needs (for example the name of a synthetic customer) is
 * therefore provided HERE, by reviewed code, and generated page objects only call this interface:
 *
 *     const syntheticData = require('../support/syntheticData');
 *     const name = syntheticData.get('customers', 'name');        // throws SYNTHETIC_FIXTURE_UNAVAILABLE when absent
 *
 * Guarantees
 *  - Only the explicitly approved (module, field) pairs in APPROVED can be read; each maps to ONE fixed variable name.
 *    Nothing here reads an arbitrary variable, enumerates the environment, or returns a value for an unknown field.
 *  - An unset, blank, malformed or oversized value means the fixture is UNAVAILABLE. There is no fallback, no
 *    default, no "pick the first row" discovery and no inference (a record whose name merely contains "QA" is not
 *    synthetic): a scenario that needs a fixture is BLOCKED, never silently passed, skipped or pointed at real data.
 *  - Errors name the variable and the field, never the value. `describe()` reports availability only.
 *  - This file lives under support/, which is outside every writable area, and ai-qa/lib/patch-tools.js refuses any
 *    patch that touches it. Adding a module or a field is a reviewed change to this file.
 *
 * Scenarios declare what they need with tags, e.g. `@synthetic-customers-name @synthetic-customers-id`. The Before hook
 * in support/hooks.js calls assertScenarioFixtures() first, before any browser or context exists.
 *
 * Dependency-free on purpose: ai-qa/ tooling (run-context, preflight) requires this file too.
 */

/** Approved synthetic fixtures. Keys are lower-case tag tokens. Variable names must match VARIABLE_NAME. */
const APPROVED = Object.freeze({
  customers: Object.freeze({
    name: 'QA_SYNTHETIC_CUSTOMER_NAME',
    id: 'QA_SYNTHETIC_CUSTOMER_ID'
  })
});

const VARIABLE_NAME = /^QA_SYNTHETIC_[A-Z0-9]+(?:_[A-Z0-9]+)*$/;
const CREDENTIAL_LIKE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|COOKIE|AUTH)/;
const FIXTURE_TAG = /^@synthetic-([a-z0-9]+)-([a-z0-9]+)$/;
const FIXTURE_TAG_PREFIX = /^@synthetic-/i;
const MAX_VALUE_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = new RegExp(`[\u0000-\u001F\u007F${String.fromCharCode(0x2028, 0x2029)}]`);

// Fail at load time (not at scenario time) if the registry ever names something that is not a synthetic-data variable.
for (const [moduleKey, fields] of Object.entries(APPROVED)) {
  if (!/^[a-z0-9]+$/.test(moduleKey)) throw new Error(`syntheticData: invalid module key ${moduleKey}`);
  for (const [field, variable] of Object.entries(fields)) {
    if (!/^[a-z0-9]+$/.test(field) || !VARIABLE_NAME.test(variable) || CREDENTIAL_LIKE.test(variable)) {
      throw new Error(`syntheticData: ${moduleKey}.${field} must map to a QA_SYNTHETIC_* data variable, got ${variable}`);
    }
  }
}

class SyntheticFixtureUnavailableError extends Error {
  /** @param {{ fixtures: Array<{ module: string, field: string, variable: string|null, reason: string }> }} details */
  constructor(details) {
    const fixtures = details.fixtures;
    super(`SYNTHETIC_FIXTURE_UNAVAILABLE: ${fixtures.map((f) => `${f.module}.${f.field} (${f.variable || 'not an approved fixture'}: ${f.reason})`).join('; ')}. Scenario BLOCKED; no substitute data is used.`);
    this.name = 'SyntheticFixtureUnavailableError';
    this.code = 'SYNTHETIC_FIXTURE_UNAVAILABLE';
    this.fixtures = fixtures;
  }
}

const norm = (value) => String(value ?? '').trim().toLowerCase();

/** Maps (module, field) to the approved variable name, or null. Never derives a name from the input. */
function variableFor(module, field) {
  const fields = Object.prototype.hasOwnProperty.call(APPROVED, norm(module)) ? APPROVED[norm(module)] : null;
  if (!fields || !Object.prototype.hasOwnProperty.call(fields, norm(field))) return null;
  return fields[norm(field)];
}

/** `{ ok: true, value }` or `{ ok: false, reason }`; the reason never contains the value. */
function inspect(env, variable) {
  const raw = env[variable];
  if (typeof raw !== 'string') return { ok: false, reason: 'not provisioned' };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: 'blank' };
  if (value.length > MAX_VALUE_LENGTH) return { ok: false, reason: `longer than ${MAX_VALUE_LENGTH} characters` };
  if (CONTROL_CHARACTERS.test(value)) return { ok: false, reason: 'contains control characters' };
  return { ok: true, value };
}

/** Tag names -> the fixtures they require. A malformed or unknown `@synthetic-*` tag requires an UNAPPROVED fixture. */
function fixtureRequirementsFromTags(tagNames) {
  const seen = new Set();
  const out = [];
  for (const tag of tagNames || []) {
    if (!FIXTURE_TAG_PREFIX.test(String(tag))) continue;
    const match = FIXTURE_TAG.exec(String(tag));
    const module = match ? match[1] : String(tag).slice(1, 60);
    const field = match ? match[2] : '';
    const key = `${module}.${field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tag: String(tag).slice(0, 80), module, field, variable: match ? variableFor(module, field) : null });
  }
  return out;
}

/**
 * Builds an accessor bound to an environment. The exported default is bound to process.env; tests pass their own.
 * Generated code must use the default export and never pass an environment.
 */
function createSyntheticData({ env = process.env } = {}) {
  const check = (module, field) => {
    const variable = variableFor(module, field);
    if (!variable) return { module: norm(module), field: norm(field), variable: null, ok: false, reason: 'not an approved fixture' };
    const result = inspect(env, variable);
    return { module: norm(module), field: norm(field), variable, ...result };
  };
  const unavailable = (checks) => new SyntheticFixtureUnavailableError({ fixtures: checks.filter((c) => !c.ok).map(({ module, field, variable, reason }) => ({ module, field, variable, reason })) });

  return {
    /** True only when the approved fixture is provisioned and well-formed. */
    has: (module, field) => check(module, field).ok,

    /** The approved value, or throws SYNTHETIC_FIXTURE_UNAVAILABLE. Never returns a default. */
    get(module, field) {
      const c = check(module, field);
      if (!c.ok) throw unavailable([c]);
      return c.value;
    },

    /** Several fields of one module at once: `{ name, id }`, or throws naming every unavailable field. */
    require(module, fields) {
      const checks = fields.map((field) => check(module, field));
      if (checks.some((c) => !c.ok)) throw unavailable(checks);
      return Object.fromEntries(checks.map((c) => [c.field, c.value]));
    },

    /** Throws when ANY fixture required by the scenario's `@synthetic-<module>-<field>` tags is unavailable. */
    assertScenarioFixtures(tagNames) {
      const required = fixtureRequirementsFromTags(tagNames);
      if (required.length === 0) return;
      const checks = required.map((r) => (r.variable ? { ...r, ...inspect(env, r.variable) } : { ...r, ok: false, reason: 'not an approved fixture' }));
      if (checks.some((c) => !c.ok)) throw unavailable(checks);
    },

    /** Availability only (booleans); never a value. Safe to log. */
    describe() {
      return Object.entries(APPROVED).flatMap(([module, fields]) => Object.entries(fields).map(([field, variable]) => ({ module, field, variable, available: inspect(env, variable).ok })));
    }
  };
}

/** Variable names of every approved fixture: the pipeline treats their VALUES as protected and redacts them everywhere. */
function approvedVariableNames() {
  return Object.values(APPROVED).flatMap((fields) => Object.values(fields));
}

const defaultInstance = createSyntheticData();

module.exports = {
  ...defaultInstance,
  createSyntheticData,
  fixtureRequirementsFromTags,
  approvedVariableNames,
  SyntheticFixtureUnavailableError,
  APPROVED,
  FIXTURE_TAG
};
