'use strict';

const net = require('node:net');

/**
 * QA-environment restrictions. The platform fails closed: a target URL is accepted only
 * when it is HTTPS, matches an explicitly configured allow pattern, matches no deny
 * pattern and does not carry credentials. Nothing here can approve a production URL.
 */

function parsePatterns(value) {
  return String(value || '')
    .split(/[,;\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatches(host, patterns) {
  const lower = host.toLowerCase();
  return patterns.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".example.com"
      return lower.endsWith(suffix) && lower.length > suffix.length;
    }
    return lower === pattern;
  });
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
  }
  return false;
}

/**
 * @returns {{ok: boolean, reasons: string[], origin?: string, host?: string, url?: URL}}
 */
function assessQaUrl(value, options = {}) {
  const allowed = options.allowedPatterns ?? parsePatterns(process.env.AI_QA_ALLOWED_HOST_PATTERNS);
  const denied = options.deniedPatterns ?? parsePatterns(process.env.AI_QA_DENIED_HOST_PATTERNS);
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? process.env.AI_QA_ALLOW_INSECURE_LOCALHOST === 'true';
  const reasons = [];

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reasons: ['QA_BASE_URL is missing or is not a valid URL'] };
  }

  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(allowInsecureLocalhost && isLocal && url.protocol === 'http:')) {
    reasons.push('QA_BASE_URL must use https');
  }
  if (url.username || url.password) reasons.push('QA_BASE_URL must not contain credentials');
  if (allowed.length === 0) {
    reasons.push('AI_QA_ALLOWED_HOST_PATTERNS is not configured (the platform fails closed)');
  } else if (!hostMatches(url.hostname, allowed) && !(allowInsecureLocalhost && isLocal)) {
    reasons.push(`Host ${url.hostname} is not in AI_QA_ALLOWED_HOST_PATTERNS`);
  }
  if (hostMatches(url.hostname, denied)) reasons.push(`Host ${url.hostname} matches AI_QA_DENIED_HOST_PATTERNS`);
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && !(allowInsecureLocalhost && isLocal)) {
    reasons.push('IP-literal hosts are not permitted');
  }

  return { ok: reasons.length === 0, reasons, origin: url.origin, host: url.hostname, url };
}

function isOriginAllowed(candidate, allowedOrigins) {
  try {
    return allowedOrigins.includes(new URL(candidate).origin);
  } catch {
    return false;
  }
}

module.exports = { parsePatterns, hostMatches, isPrivateAddress, assessQaUrl, isOriginAllowed };
