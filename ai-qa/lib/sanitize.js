'use strict';

/**
 * Sanitisation and secret detection for every artifact that leaves the runner.
 * Policy: never persist passwords, tokens, cookies, authorization headers,
 * storage state, e-mail addresses of real accounts or phone numbers.
 */

const REDACTED = {
  secret: '[REDACTED_SECRET]',
  token: '[REDACTED_TOKEN]',
  email: '[REDACTED_EMAIL]',
  phone: '[REDACTED_PHONE]',
  header: '[REDACTED_HEADER]'
};

// Reserved/synthetic domains that are safe to keep in artifacts.
const SAFE_EMAIL_DOMAINS = ['example.invalid', 'example.test', 'example.com', 'example.org'];

const TOKEN_PATTERNS = [
  { name: 'anthropic-key', regex: /sk-ant-[A-Za-z0-9_-]{8,}/g },
  { name: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'github-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g },
  { name: 'bearer', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi },
  { name: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g }
];

const HEADER_LINE = /^\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:.*$/gim;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
// Deliberately narrow (international "+CC number", Indian mobile, US "(555) 555-5555") so ISO
// timestamps, epoch values and counters in artifacts do not trigger false positives.
const PHONE = /(?<![\w.])(?:\+\d{1,3}[\s-]?\d{6,12}|[6-9]\d{9}|\(\d{3}\)\s?\d{3}-\d{4})(?![\w.])/g;
const STORAGE_STATE_HINT = /"(?:cookies|origins)"\s*:\s*\[/;

/**
 * Approved SYMBOLIC credential references. Agents write these NAMES into artifacts; the browser layer
 * substitutes the real value at runtime. They are plain identifiers and never match a sensitive pattern.
 */
const SYMBOLIC_CREDENTIAL_NAMES = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE'];

/** Accepts plain values or { name, value } pairs. Names (never values) may appear in diagnostics. */
function secretEntries(secretValues) {
  const seen = new Set();
  const entries = [];
  for (const item of secretValues || []) {
    const value = typeof item === 'string' ? item : item && item.value;
    const name = typeof item === 'string' ? undefined : item && item.name;
    if (typeof value !== 'string' || value.length < 4 || seen.has(value)) continue;
    seen.add(value);
    entries.push({ name, value });
  }
  // Longest first so a secret that contains another is replaced whole.
  return entries.sort((a, b) => b.value.length - a.value.length);
}

function usableSecrets(secretValues) {
  return secretEntries(secretValues).map((e) => e.value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactText(input, { secretValues = [], redactEmails = true, redactPhones = true } = {}) {
  let text = String(input ?? '');
  for (const secret of usableSecrets(secretValues)) {
    text = text.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED.secret);
  }
  text = text.replace(HEADER_LINE, REDACTED.header);
  for (const { regex } of TOKEN_PATTERNS) text = text.replace(regex, REDACTED.token);
  if (redactEmails) {
    text = text.replace(EMAIL, (match, domain) =>
      SAFE_EMAIL_DOMAINS.includes(domain.toLowerCase()) ? match : REDACTED.email
    );
  }
  if (redactPhones) text = text.replace(PHONE, REDACTED.phone);
  return text;
}

/** Returns a list of findings (never the sensitive value itself). */
function findSensitive(input, { secretValues = [], checkEmails = true, checkPhones = true } = {}) {
  const text = String(input ?? '');
  const findings = [];
  for (const { name, value } of secretEntries(secretValues)) {
    if (text.includes(value)) findings.push({ type: 'configured-secret', ...(name ? { secretName: name } : {}), detail: 'a configured secret value is present' });
  }
  for (const { name, regex } of TOKEN_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) findings.push({ type: name, detail: `${name} pattern present` });
  }
  HEADER_LINE.lastIndex = 0;
  if (HEADER_LINE.test(text)) findings.push({ type: 'auth-header', detail: 'authorization/cookie header line present' });
  if (STORAGE_STATE_HINT.test(text)) findings.push({ type: 'storage-state', detail: 'browser storage-state structure present' });
  if (checkEmails) {
    for (const match of text.matchAll(EMAIL)) {
      if (!SAFE_EMAIL_DOMAINS.includes(match[1].toLowerCase())) {
        findings.push({ type: 'email', detail: 'non-synthetic e-mail address present' });
        break;
      }
    }
  }
  PHONE.lastIndex = 0;
  if (checkPhones && PHONE.test(text)) findings.push({ type: 'phone', detail: 'phone-number-like value present' });
  PHONE.lastIndex = 0;
  return findings;
}

/** Strip credentials, query and fragment: artifacts keep origin + path only. */
function sanitizeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

module.exports = { REDACTED, redactText, findSensitive, sanitizeUrl, SAFE_EMAIL_DOMAINS, SYMBOLIC_CREDENTIAL_NAMES, secretEntries };
