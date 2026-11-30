'use strict';

/**
 * Authorisation of the triggering user BEFORE any credential is exposed or Claude is invoked.
 * Rule: the user must hold admin/maintain/write permission on the repository AND, when the
 * AI_QA_ALLOWED_USERS variable is set, appear in that comma-separated allow-list.
 */

const ALLOWED_PERMISSIONS = ['admin', 'maintain', 'write'];
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

function authorize({ actor, permission, allowList }) {
  if (typeof actor !== 'string' || !LOGIN.test(actor)) return { authorized: false, reason: 'actor login is missing or malformed' };
  const list = String(allowList || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (list.length > 0 && !list.includes(actor.toLowerCase())) return { authorized: false, reason: `actor is not in AI_QA_ALLOWED_USERS` };
  if (!ALLOWED_PERMISSIONS.includes(String(permission))) return { authorized: false, reason: `actor repository permission is "${String(permission).slice(0, 20)}" (need write, maintain or admin)` };
  return { authorized: true, reason: 'ok' };
}

module.exports = { authorize, ALLOWED_PERMISSIONS };
