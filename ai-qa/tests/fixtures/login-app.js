'use strict';

/**
 * A tiny stand-in for the OneZae admin login used ONLY by local verification of the AI QA
 * platform (adapter, Playwright MCP, preflight, guard). It is not the real application and
 * every credential below is synthetic.
 */

const http = require('node:http');

const VALID = { email: 'qa.admin@example.test', password: 'Synthetic-Passw0rd!' };

const loginPage = `<!doctype html><html><head><title>OneZae Admin</title></head><body>
<h1>OneZae Admin</h1>
<form id="f" novalidate>
  <label for="e">Email/Username*</label><input id="e" aria-label="Email/Username*">
  <label for="p">Password*</label><input id="p" type="password" aria-label="Password*">
  <button type="submit">Log In</button>
</form>
<div id="msg" role="alert"></div>
<script>
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = document.getElementById('e').value, password = document.getElementById('p').value;
  const msg = document.getElementById('msg');
  if (!email) { msg.textContent = 'Enter your email'; return; }
  if (!password) { msg.textContent = 'Enter your password'; return; }
  const r = await fetch('/api/login', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ email, password }) });
  if (r.ok) location.href = '/dashboard'; else msg.textContent = 'Invalid credentials. Please try again.';
});
</script></body></html>`;

const dashboardPage = `<!doctype html><title>Dashboard</title><body><h1>Dashboard</h1>
<nav><a href="/rides">Rides Operations</a> <a href="/customers">Customers</a> <a href="/reports">Reports</a> <a href="/settings">Settings</a></nav>
<p>Signed in as admin.</p></body>`;

function createLoginApp({ tunnelWarning = false, noFailureMessage = false } = {}) {
  // noFailureMessage simulates a genuine application defect: rejected logins show no feedback.
  const page = noFailureMessage ? loginPage.replace("msg.textContent = 'Invalid credentials. Please try again.'", "msg.textContent = email.includes('unregistered') ? '' : 'Invalid credentials. Please try again.'") : loginPage;
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    if (tunnelWarning && !req.headers.cookie?.includes('tunnel=ok') && url.pathname === '/login') {
      return send(200, 'text/html', '<!doctype html><title>Tunnel</title><p>You are about to connect to a developer tunnel at: example.devtunnels.ms</p><button onclick="document.cookie=\'tunnel=ok; path=/\';location.reload()">Continue</button>');
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw);
          if (body.email === VALID.email && body.password === VALID.password) return send(200, 'application/json', '{"ok":true}');
        } catch { /* fallthrough */ }
        return send(401, 'application/json', '{"ok":false}');
      });
      return undefined;
    }
    if (url.pathname === '/login') return send(200, 'text/html', page);
    if (url.pathname === '/dashboard') return send(200, 'text/html', dashboardPage);
    if (url.pathname === '/') { res.writeHead(302, { location: '/login' }); return res.end(); }
    return send(404, 'text/plain', 'not found');
  });
}

async function startLoginApp(options) {
  const server = createLoginApp(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

module.exports = { startLoginApp, createLoginApp, VALID };
