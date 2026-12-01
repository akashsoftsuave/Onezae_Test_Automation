'use strict';

const dns = require('node:dns').promises;
const https = require('node:https');
const http = require('node:http');
const { assessQaUrl, isPrivateAddress, isOriginAllowed } = require('./origins');

/**
 * Environment preflight: proves the QA application is reachable BEFORE any agent or browser job
 * runs. Nothing is assumed about devtunnels.ms / ngrok URLs: they are tested.
 */

const TUNNEL_PATTERNS = [
  { name: 'Dev Tunnels', re: /You are about to connect to a developer tunnel/i },
  { name: 'ngrok', re: /You are about to visit|ngrok-free\.(?:app|dev)|ERR_NGROK/i }
];

function request(url, { timeoutMs = 15000, maxBytes = 200_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, { method: 'GET', timeout: timeoutMs, headers: { 'user-agent': 'onezae-ai-qa-preflight/1.0', accept: 'text/html,*/*' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= maxBytes) chunks.push(chunk);
        else res.destroy();
      });
      res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end();
  });
}

async function followRedirects(startUrl, allowedOrigins, { maxHops = 4, fetcher = request } = {}) {
  let url = startUrl;
  const hops = [];
  for (let i = 0; i <= maxHops; i += 1) {
    const response = await fetcher(url);
    hops.push({ url, status: response.status });
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      const next = new URL(response.headers.location, url).href;
      if (!isOriginAllowed(next, allowedOrigins)) return { response, hops, blockedRedirect: new URL(next).origin };
      url = next;
      continue;
    }
    return { response, hops, finalUrl: url };
  }
  return { hops, tooManyRedirects: true };
}

async function runEnvironmentPreflight({ baseUrl, env = process.env, resolver = dns.lookup.bind(dns), fetcher = request }) {
  const checks = [];
  const blockers = [];
  const add = (name, status, detail) => {
    checks.push({ name, status, detail: String(detail).slice(0, 580) });
    if (status === 'FAIL') blockers.push(`${name}: ${detail}`);
  };

  const assessment = assessQaUrl(baseUrl);
  if (!assessment.ok) {
    add('QA URL policy', 'FAIL', assessment.reasons.join('; '));
    return { overall: 'FAIL', checks, blockers, target: '' };
  }
  add('QA URL policy', 'PASS', `host ${assessment.host} is an approved QA host`);
  const origin = assessment.origin;

  let addresses = [];
  try {
    addresses = await resolver(assessment.host, { all: true });
    add('DNS resolution', 'PASS', `${addresses.length} address(es) resolved`);
  } catch (error) {
    add('DNS resolution', 'FAIL', `${assessment.host} did not resolve: ${error.code || error.message}`);
    return { overall: 'FAIL', checks, blockers, target: origin };
  }
  const privateHit = addresses.find((a) => isPrivateAddress(a.address));
  if (privateHit && env.AI_QA_ALLOW_PRIVATE_NETWORK !== 'true') {
    add('Network exposure', 'FAIL', 'host resolves to a private/loopback address; use a self-hosted runner and set AI_QA_ALLOW_PRIVATE_NETWORK=true');
    return { overall: 'FAIL', checks, blockers, target: origin };
  }
  add('Network exposure', 'PASS', privateHit ? 'private address explicitly permitted' : 'public address');

  const loginUrl = new URL('/login', origin).href;
  let result;
  try {
    result = await followRedirects(loginUrl, [origin], { fetcher });
  } catch (error) {
    add('HTTPS connectivity', 'FAIL', `${error.code || ''} ${error.message}`.trim());
    return { overall: 'FAIL', checks, blockers, target: origin };
  }
  if (result.blockedRedirect) {
    add('HTTPS connectivity', 'FAIL', `redirected to ${result.blockedRedirect}, which is outside the approved origin`);
    return { overall: 'FAIL', checks, blockers, target: origin };
  }
  if (result.tooManyRedirects) {
    add('HTTPS connectivity', 'FAIL', 'too many redirects');
    return { overall: 'FAIL', checks, blockers, target: origin };
  }
  add('HTTPS connectivity', 'PASS', `TLS connection established, final status ${result.response.status}`);

  const { status, body, headers } = result.response;
  if (status >= 200 && status < 300) add('Application response', 'PASS', `HTTP ${status} from /login`);
  else add('Application response', 'FAIL', `HTTP ${status} from /login`);

  const tunnel = TUNNEL_PATTERNS.find((t) => t.re.test(body));
  if (tunnel) add('Tunnel warning page', 'WARN', `${tunnel.name} interstitial detected; the browser agent is permitted to dismiss it`);
  else add('Tunnel warning page', 'PASS', 'no interstitial detected in the HTTP response');

  const rootRedirect = await followRedirects(origin + '/', [origin], { fetcher }).catch(() => null);
  const rootFinal = rootRedirect && rootRedirect.finalUrl ? new URL(rootRedirect.finalUrl).pathname : null;
  add('Authentication requirement', rootFinal === '/login' ? 'PASS' : 'WARN', rootFinal === '/login' ? 'unauthenticated "/" redirects to /login' : `unauthenticated "/" ended at ${rootFinal || 'unknown'} (SPA routing may defer the redirect to the browser)`);

  const looksLikeLogin = /login|log in|email\/username/i.test(body);
  const isHtml = /text\/html/i.test(String(headers['content-type'] || ''));
  if (tunnel) add('Login page identity', 'SKIPPED', 'interstitial present; identity is verified in the browser job');
  else if (!isHtml) add('Login page identity', 'FAIL', `content-type ${headers['content-type'] || 'unknown'} is not HTML`);
  else if (looksLikeLogin) add('Login page identity', 'PASS', 'HTML mentions login');
  else add('Login page identity', 'WARN', 'HTML shell does not mention login (client-rendered SPA); definitive identity check runs in the browser job');

  const overall = blockers.length > 0 ? 'FAIL' : 'PASS';
  return { overall, checks, blockers, target: `${origin}/login` };
}

module.exports = { runEnvironmentPreflight, followRedirects, request, TUNNEL_PATTERNS };
