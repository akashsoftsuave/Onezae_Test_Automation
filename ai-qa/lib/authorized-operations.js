'use strict';

/**
 * Which data operations a GitHub issue authorises, derived deterministically from its "Testing scope" text.
 *
 *   default                                   read   (navigation, UI element checks, searching, viewing: nothing is changed)
 *   Authorized operations: read, create       exactly those
 *   Authorized operations: CRUD               create, read, update, delete
 *   Read-only                                 read   (and any directive that also grants a write is ignored: conflicting
 *                                             instructions fail closed)
 *
 * Deliberately a structured directive, not keyword spotting in prose: a scope such as "validate the registration date column"
 * or "add a filter" must never be read as permission to create records, and deletion is only ever granted by the word
 * `delete` (or `CRUD`) in an explicit directive. The issue text is untrusted input, but it comes from an authorised requester
 * and is the documented place where the testing scope is defined; the result is only ever used to NARROW what agents and
 * generated automation may do.
 *
 * Dependency-free: this file is required by the issue parser, the run context, the validators and the test runner.
 */

const ALL_OPERATIONS = Object.freeze(['read', 'create', 'update', 'delete']);

const DIRECTIVE = /\b(?:authori[sz]ed|allowed|permitted)\s+(?:data\s+)?(?:operations?|actions?)\s*[:=-]\s*([^\n\r]{0,200})/gi;
const READ_ONLY = /\b(?:read[- ]?only|view[- ]?only)\b/i;
const TOKEN_OPERATIONS = Object.freeze({
  read: ['read'], view: ['read'],
  create: ['create'], add: ['create'],
  update: ['update'], edit: ['update'], modify: ['update'],
  delete: ['delete'], remove: ['delete'],
  crud: ALL_OPERATIONS
});

/** @returns {{ operations: string[], source: 'default'|'directive'|'read-only', note: string }} `read` is always included. */
function deriveAuthorizedOperations(testingScope) {
  const text = String(testingScope || '').slice(0, 5000);
  const granted = new Set(['read']);
  let directives = 0;
  for (const match of text.matchAll(DIRECTIVE)) {
    directives += 1;
    for (const token of match[1].toLowerCase().split(/[^a-z]+/).filter(Boolean)) {
      for (const op of TOKEN_OPERATIONS[token] || []) granted.add(op);
    }
  }
  const writes = ALL_OPERATIONS.filter((op) => op !== 'read' && granted.has(op));
  if (READ_ONLY.test(text)) {
    return { operations: ['read'], source: 'read-only', note: writes.length > 0 ? 'The scope says read-only and also lists write operations; conflicting instructions fail closed to read-only.' : '' };
  }
  if (directives > 0 && writes.length > 0) return { operations: ALL_OPERATIONS.filter((op) => granted.has(op)), source: 'directive', note: '' };
  return { operations: ['read'], source: 'default', note: '' };
}

/** Parses AI_QA_DATA_OPERATIONS-style lists ("read,create"). Unknown tokens are ignored; empty/absent means read only. */
function parseOperationList(value) {
  const parsed = new Set(['read']);
  for (const token of String(value || '').toLowerCase().split(/[^a-z]+/).filter(Boolean)) if (ALL_OPERATIONS.includes(token)) parsed.add(token);
  return ALL_OPERATIONS.filter((op) => parsed.has(op));
}

module.exports = { ALL_OPERATIONS, deriveAuthorizedOperations, parseOperationList };

const WRITE_OPERATIONS = Object.freeze(['create', 'update', 'delete']);

/**
 * Cross-checks manual test cases / execution results against what the issue authorised.
 *  - a case whose `operation` is not authorised is an ERROR (the agent went beyond the issue's scope);
 *  - an EXECUTED case (PASS/FAIL) that creates, updates or deletes data must record what happened to its synthetic records
 *    (`cleanup`), and a `cleanup.status` of FAILED is surfaced as a warning so leftovers get removed.
 * `authorized` null/undefined (no run context, e.g. the agent's own self-check) skips the authorisation part only.
 * @returns {{ errors: string[], warnings: string[] }}
 */
function validateManualOperations({ cases, results, authorized }) {
  const errors = [];
  const warnings = [];
  const byId = new Map(((results && results.executions) || []).map((e) => [e.testCaseId, e]));
  for (const testCase of (cases && cases.testCases) || []) {
    const operation = testCase.operation;
    if (!operation) continue;
    if (Array.isArray(authorized) && !authorized.includes(operation)) {
      errors.push(`${testCase.id}: operation "${operation}" is not authorised by the issue's testing scope (authorised: ${authorized.join(', ')}); read-only issues are never expanded into state-changing operations`);
    }
    const execution = byId.get(testCase.id);
    if (WRITE_OPERATIONS.includes(operation) && execution && ['PASS', 'FAIL'].includes(execution.status) && !execution.cleanup) {
      errors.push(`${testCase.id}: a case that ${operation}s data must record cleanup (DONE, NOT_REQUIRED, NOT_SUPPORTED or FAILED) for the synthetic records it created`);
    }
    if (execution && execution.cleanup && execution.cleanup.status === 'FAILED') {
      warnings.push(`${testCase.id}: cleanup FAILED, so synthetic test records may remain in the QA application and need manual removal`);
    }
  }
  return { errors, warnings };
}

module.exports.WRITE_OPERATIONS = WRITE_OPERATIONS;
module.exports.validateManualOperations = validateManualOperations;
