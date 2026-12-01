'use strict';

/**
 * TRUSTED test-data lifecycle for scenarios that create, change or remove records. Generated page objects call this
 * interface; they cannot modify it (it lives under support/, which no patch may touch).
 *
 * The default strategy for module testing (Customers, Fleets, Payments, ...): no pre-provisioned data and no extra
 * GitHub secrets. A scenario that is authorised to change data
 *   1. generates a unique synthetic record        uniqueName('customers'), uniqueEmail('customers')
 *   2. creates it through the application UI       beforeCreate(), then register(...)
 *   3. reads / updates / deletes ONLY that record  beforeUpdate(module, name), beforeDelete(module, name)
 *   4. is cleaned up afterwards                    the After hook runs cleanupAll(), verifies removal and reports failures
 *
 * Guarantees
 *  - Only records registered in THIS scenario (or an explicitly approved fixture, see adoptFixture) can be updated or deleted,
 *    and they must carry the AUTOQA- marker unless they are such a fixture. An arbitrary existing record, a real customer, or a
 *    row that merely looks like test data is rejected with TEST_RECORD_NOT_OWNED (the value is never echoed: it may be personal).
 *  - Operations are limited to those the GitHub issue authorised (AI_QA_DATA_OPERATIONS, set by the pipeline from the
 *    issue's testing scope). Unset means READ ONLY (fail closed). An operation that is not authorised, or a record that cannot
 *    safely be created, is TEST_OPERATION_NOT_AUTHORIZED / TEST_RECORD_BLOCKED: the scenario is BLOCKED, never passed and never
 *    redirected to other data.
 *  - Cleanup that does not complete (or whose verification finds the record still present) fails the scenario with
 *    TEST_DATA_CLEANUP_FAILED, naming the leftover synthetic records so a human can remove them.
 *
 * Generated values use only the AUTOQA- marker and the reserved example.test domain; no personal data.
 * Dependency-free apart from the optional fixture interface (support/syntheticData.js).
 */

const crypto = require('node:crypto');
const syntheticData = require('./syntheticData');

const MARKER = 'AUTOQA';
const OPERATIONS = Object.freeze(['read', 'create', 'update', 'delete']);

class TestRecordError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'TestRecordError';
    this.code = code;
    Object.assign(this, details);
  }
}

const keyOf = (module) => String(module ?? '').trim().toLowerCase();
const tidy = (value, max) => String(value ?? '').replace(/[^A-Za-z0-9]+/g, '').toLowerCase().slice(0, max);
const oneLine = (value, max = 120) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function parseOperations(value) {
  const parsed = new Set(['read']);
  for (const token of String(value || '').toLowerCase().split(/[^a-z]+/).filter(Boolean)) if (OPERATIONS.includes(token)) parsed.add(token);
  return OPERATIONS.filter((op) => parsed.has(op));
}

/** Builds a ledger bound to an environment and clock. The exported default uses process.env; tests inject their own. */
function createTestRecords({ env = process.env, now = () => Date.now(), random = (bytes) => crypto.randomBytes(bytes).toString('hex'), fixtures = syntheticData } = {}) {
  let ledger = [];
  let sequence = 0;
  // Unique even for names generated in the same millisecond: a per-process counter plus randomness (never randomness alone).
  const suffix = () => `${(sequence++).toString(36)}${random(1)}`;

  const authorized = () => parseOperations(env.AI_QA_DATA_OPERATIONS);
  const find = (module, value) => {
    const wanted = String(value ?? '').trim();
    if (wanted === '') return undefined;
    return ledger.find((r) => r.module === keyOf(module) && !r.removed && (r.name === wanted || (r.id !== undefined && r.id === wanted)));
  };

  const api = {
    /** Called by the Before hook: every scenario starts with an empty ledger. */
    begin() { ledger = []; },

    authorizedOperations: authorized,

    /** Throws TEST_OPERATION_NOT_AUTHORIZED (=> scenario BLOCKED) unless the issue authorised the operation. */
    requireAuthorized(operation) {
      const op = String(operation).toLowerCase();
      if (!OPERATIONS.includes(op)) throw new TestRecordError('TEST_OPERATION_NOT_AUTHORIZED', `unknown operation ${oneLine(operation, 30)}. Scenario BLOCKED.`);
      if (!authorized().includes(op)) throw new TestRecordError('TEST_OPERATION_NOT_AUTHORIZED', `${op} is not authorised for this run (authorised: ${authorized().join(', ')}). Scenario BLOCKED; the application is not changed.`);
    },

    /** A unique synthetic name, e.g. AUTOQA-customer-mx4m3nok-a3f. Recognisable, never personal, cheap to find and clean up. */
    uniqueName(module, label = '') {
      const parts = [MARKER, tidy(module, 8) || 'rec'];
      if (tidy(label, 12)) parts.push(tidy(label, 12));
      parts.push(now().toString(36).slice(-8), suffix());
      return parts.join('-');
    },

    /** A unique synthetic e-mail on the reserved example.test domain, e.g. autoqa.customer.mx4m3nok.a3f@example.test */
    uniqueEmail(module) {
      return `${MARKER.toLowerCase()}.${tidy(module, 8) || 'rec'}.${now().toString(36).slice(-8)}.${suffix()}@example.test`;
    },

    /** Call BEFORE creating a record. */
    beforeCreate() { api.requireAuthorized('create'); },

    /**
     * Record a record this scenario created. `cleanup(currentName)` removes it (UI or API) and `verifyRemoved(currentName)` returns
     * true once it is gone (both receive the CURRENT name, which changes after renamed());
     * the After hook runs them for every record that was not already removed (markRemoved) during the scenario.
     */
    register(module, { name, id, cleanup, verifyRemoved } = {}) {
      const value = String(name ?? '').trim();
      if (!value.startsWith(`${MARKER}-`)) throw new TestRecordError('TEST_RECORD_NOT_OWNED', `${keyOf(module)} records are registered only with a generated ${MARKER}- name (use uniqueName); nothing was registered.`);
      if (typeof cleanup !== 'function') throw new TestRecordError('TEST_RECORD_NOT_OWNED', `${keyOf(module)} record ${value} needs a cleanup function; nothing was registered.`);
      ledger.push({ module: keyOf(module), name: value, id: id === undefined ? undefined : String(id).trim(), cleanup, verifyRemoved, removed: false, fixture: false });
    },

    /**
     * Treat an approved, pre-provisioned fixture (support/syntheticData.js) as usable for this scenario. Throws
     * SYNTHETIC_FIXTURE_UNAVAILABLE (=> BLOCKED) when it is not provisioned. It is never cleaned up automatically.
     */
    adoptFixture(module, field) {
      const value = fixtures.get(module, field);
      if (!ledger.some((r) => r.module === keyOf(module) && r.name === value)) ledger.push({ module: keyOf(module), name: value, id: undefined, cleanup: null, verifyRemoved: null, removed: false, fixture: true });
      return value;
    },

    owns(module, value) { return Boolean(find(module, value)); },

    /** Throws TEST_RECORD_NOT_OWNED unless the record was created by this scenario (or adopted as an approved fixture). */
    requireOwned(module, value) {
      const record = find(module, value);
      if (!record || (!record.fixture && !record.name.startsWith(`${MARKER}-`))) {
        throw new TestRecordError('TEST_RECORD_NOT_OWNED', `the ${keyOf(module)} record is not one created by this scenario or approved as a fixture, so it is not modified or deleted (value withheld).`);
      }
      return record;
    },

    /** Call BEFORE updating a record: update must be authorised and the record must be owned. */
    beforeUpdate(module, value) { api.requireAuthorized('update'); return api.requireOwned(module, value); },

    /** Call BEFORE deleting a record: deletion must be explicitly authorised and the record must be owned. */
    beforeDelete(module, value) { api.requireAuthorized('delete'); return api.requireOwned(module, value); },

    /** The record was renamed through the UI: keep ownership pointing at its current name. */
    renamed(module, from, to) {
      const record = api.requireOwned(module, from);
      const next = String(to ?? '').trim();
      if (!record.fixture && !next.startsWith(`${MARKER}-`)) throw new TestRecordError('TEST_RECORD_NOT_OWNED', `a renamed ${keyOf(module)} record must keep the ${MARKER}- marker (use uniqueName).`);
      record.name = next;
    },

    /** The scenario deleted the record and verified it is gone: nothing is left for cleanup. */
    markRemoved(module, value) {
      const record = find(module, value);
      if (record) record.removed = true;
    },

    /** The required record cannot be created safely (feature absent, form unavailable, ...): BLOCKED, with no workaround. */
    blocked(reason) {
      throw new TestRecordError('TEST_RECORD_BLOCKED', `${oneLine(reason, 200)}. Scenario BLOCKED; no existing record is used instead.`);
    },

    /** Records still to be cleaned up (synthetic names only; safe to log). */
    pending() { return ledger.filter((r) => !r.removed && !r.fixture).map((r) => ({ module: r.module, name: r.name })); },

    /** Runs cleanup for every remaining record, newest first, and verifies removal. Never throws; returns what happened. */
    async cleanupAll() {
      const cleaned = [];
      const failed = [];
      for (const record of [...ledger].reverse()) {
        if (record.removed || record.fixture) continue;
        try {
          // Both callbacks receive the record's CURRENT name (it may have been renamed since it was registered), so a cleanup
          // cannot silently target a stale name and leave the renamed record behind.
          await record.cleanup(record.name);
          if (typeof record.verifyRemoved === 'function' && (await record.verifyRemoved(record.name)) !== true) throw new Error('still present after cleanup');
          record.removed = true;
          cleaned.push({ module: record.module, name: record.name });
        } catch (error) {
          failed.push({ module: record.module, name: record.name, reason: oneLine(`${error && error.name ? error.name : 'Error'}: ${error && error.message ? error.message : error}`, 120) });
        }
      }
      return { cleaned, failed };
    },

    /** Turns a cleanup report with failures into the error that fails the scenario (null when everything was removed). */
    cleanupError(report) {
      if (!report || report.failed.length === 0) return null;
      return new TestRecordError('TEST_DATA_CLEANUP_FAILED', `${report.failed.length} synthetic record(s) could not be cleaned up and need manual removal: ${report.failed.map((f) => `${f.module} ${f.name} (${f.reason})`).join('; ')}`, { leftovers: report.failed });
    }
  };
  return api;
}

const defaultInstance = createTestRecords();

module.exports = { ...defaultInstance, createTestRecords, TestRecordError, MARKER, OPERATIONS };
