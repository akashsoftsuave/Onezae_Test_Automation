'use strict';

const fs = require('node:fs');
const dotenv = require('dotenv');
const { redactText } = require('./sanitize');

/**
 * The privacy boundary for everything a browser tool returns to the model.
 *
 * Real QA credentials exist only in the trusted browser process (adapter or the proxy in front of Playwright
 * MCP). Every tool response passes through `sanitizeToolResult` BEFORE it enters the agent's context:
 *  - each configured secret is replaced by `<secret>NAME</secret>`, matched case-insensitively, ignoring
 *    zero-width/soft-hyphen characters and in percent-/HTML-encoded form (Playwright MCP alone masks only the
 *    byte-exact value);
 *  - every other e-mail address, phone number, token (JWT, bearer, API key) and authorization/cookie header is
 *    replaced by a typed placeholder;
 *  - non-text content (images, resources) is never forwarded.
 * Element references, accessible names, roles, URLs (origin + path) and visible wording are preserved, so
 * functional observations keep working.
 */

const ZERO_WIDTH = /[​-‍⁠﻿­]/g;
const MIN_SECRET_LENGTH = 3;
const APPROVED_NAMES = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE'];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Textual forms a page or an error message may use for the same value. */
function variantsOf(value) {
  const forms = new Set([value]);
  forms.add(encodeURIComponent(value));
  forms.add(value.replace(/@/g, '%40'));
  forms.add(value.replace(/@/g, '&#64;').replace(/@/g, '&#x40;'));
  forms.add(value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  forms.add(JSON.stringify(value).slice(1, -1));
  return [...forms].filter((form) => form.length >= MIN_SECRET_LENGTH);
}

/**
 * @param {{ secrets?: Record<string, string>, redactPhones?: boolean }} options
 */
function createSanitizer({ secrets = {}, redactPhones = true } = {}) {
  const entries = Object.entries(secrets)
    .filter(([, value]) => typeof value === 'string' && value.length >= MIN_SECRET_LENGTH)
    .flatMap(([name, value]) => variantsOf(value).map((form) => ({ name, form })))
    .sort((a, b) => b.form.length - a.form.length); // longest first: a secret that contains another is masked whole
  const patterns = entries.map(({ name, form }) => ({ name, regex: new RegExp(escapeRegExp(form), 'gi') }));

  function text(input) {
    let output = String(input ?? '').replace(ZERO_WIDTH, '');
    for (const { name, regex } of patterns) output = output.replace(regex, () => `<secret>${name}</secret>`);
    return redactText(output, { redactEmails: true, redactPhones });
  }

  function deep(value) {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(deep);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), deep(item)]));
    return value;
  }

  /** An MCP `tools/call` result in, a safe one out. Only text content is ever forwarded. */
  function result(raw) {
    const safe = { content: [] };
    for (const block of (raw && raw.content) || []) {
      if (block && block.type === 'text') safe.content.push({ type: 'text', text: text(block.text) });
      else safe.content.push({ type: 'text', text: `[${block && block.type ? block.type : 'non-text'} content omitted by the privacy boundary]` });
    }
    if (raw && raw.isError) safe.isError = true;
    if (raw && raw.structuredContent !== undefined) safe.structuredContent = deep(raw.structuredContent);
    return safe;
  }

  return { text, result, deep, protects: [...new Set(entries.map((e) => e.name))] };
}

/** Reads the approved secrets from the 0600 dotenv file. Never throws; an unreadable file means "no secrets". */
function loadSecretsFile(file, allowed = APPROVED_NAMES) {
  if (!file) return {};
  try {
    const parsed = dotenv.parse(fs.readFileSync(file));
    return Object.fromEntries(Object.entries(parsed).filter(([name, value]) => allowed.includes(name) && value));
  } catch {
    return {};
  }
}

/**
 * Coarse, value-free description of a secret, for diagnostics only. Exact lengths are deliberately not reported.
 * A secret that is short or word-like cannot be scanned for safely as plain text: ordinary words contain it.
 */
function describeSecretShape(name, value) {
  const length = typeof value === 'string' ? value.length : 0;
  const emailShaped = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(value || ''));
  const wordLike = /^[A-Za-z]+$/.test(String(value || ''));
  const size = length < 6 ? 'under 6 characters' : length < 10 ? '6-9 characters' : '10+ characters';
  const weakForTextScan = /_EMAIL$/.test(name) ? !emailShaped && (length < 10 || wordLike) : length < 8 || (wordLike && length < 10);
  return { name, size, emailShaped: /_EMAIL$/.test(name) ? emailShaped : undefined, wordLike, weakForTextScan };
}

module.exports = { createSanitizer, loadSecretsFile, describeSecretShape, variantsOf, APPROVED_NAMES, ZERO_WIDTH };
