'use strict';

/**
 * Real-browser verification of both browser modes against a local fake login app:
 *  - ControlledBrowser (the fallback adapter) directly,
 *  - the adapter and Playwright MCP through the real MCP stdio protocol (probeBrowserMode).
 * Tests skip (not pass silently) when no browser can be launched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const { ControlledBrowser, ControlledBrowserError } = require('../browser-adapter/controller');
const { probeBrowserMode } = require('../lib/browser-probe');
const { startLoginApp, VALID } = require('./fixtures/login-app');

const channel = process.env.AI_QA_BROWSER_CHANNEL || undefined;
let browserAvailable = true;

async function canLaunch() {
  try {
    const b = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    await b.close();
    return true;
  } catch {
    return false;
  }
}

async function withBrowser(options, fn) {
  const app = await startLoginApp(options.app);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-adapter-'));
  const browser = await new ControlledBrowser({ chromium, allowedOrigins: [app.origin], secrets: { QA_ADMIN_EMAIL: VALID.email, QA_ADMIN_PASSWORD: VALID.password }, maxActions: options.maxActions || 50, outDir, channel }).start();
  try {
    await fn({ browser, app, outDir });
  } finally {
    await browser.close();
    await app.close();
  }
}

test.before(async () => { browserAvailable = await canLaunch(); });
const itBrowser = (name, fn) => test(name, async (t) => { if (!browserAvailable) return t.skip('no browser available'); return fn(t); });

itBrowser('adapter: iterative agent-style interaction (navigate, observe, type secret by name, submit, verify)', async () => {
  await withBrowser({}, async ({ browser, app }) => {
    const nav = await browser.navigate(`${app.origin}/login`);
    assert.match(nav, /Page URL: http:\/\/127\.0\.0\.1:\d+\/login/);
    const snap = await browser.snapshot();
    assert.match(snap, /textbox "Email\/Username\*"/);
    assert.match(snap, /button "Log In"/);

    // Blank submit -> validation (observable state, no credentials).
    await browser.click({ by: 'role', role: 'button', name: 'Log In' });
    const validation = await browser.snapshot();
    assert.match(validation, /Enter your email/);

    // Typing secrets by NAME; their values must never come back to the caller.
    const typed = await browser.type({ by: 'label', value: 'Email/Username*' }, { secretName: 'QA_ADMIN_EMAIL' });
    assert.ok(!typed.includes(VALID.email));
    await browser.type({ by: 'label', value: 'Password*' }, { secretName: 'QA_ADMIN_PASSWORD' });
    const filled = await browser.snapshot();
    assert.ok(!filled.includes(VALID.password) && !filled.includes(VALID.email), 'snapshot masks secret values');
    assert.match(filled, /<secret>QA_ADMIN_(EMAIL|PASSWORD)<\/secret>/);

    await browser.click({ by: 'role', role: 'button', name: 'Log In' });
    await browser.waitFor({ text: 'Signed in as admin' });
    const dash = await browser.verifyVisible({ by: 'role', role: 'link', name: 'Rides Operations' });
    assert.match(dash, /Visible: true/);
    assert.match(await browser.getState(), /Page URL: http:\/\/127\.0\.0\.1:\d+\/dashboard/);
  });
});

itBrowser('adapter: wrong credentials produce a visible failure (negative scenario)', async () => {
  await withBrowser({}, async ({ browser, app }) => {
    await browser.navigate(`${app.origin}/login`);
    await browser.type({ by: 'label', value: 'Email/Username*' }, { text: 'someone@example.invalid' });
    await browser.type({ by: 'label', value: 'Password*' }, { text: 'Invalid-0123456789' });
    await browser.click({ by: 'role', role: 'button', name: 'Log In' });
    await browser.waitFor({ text: 'Invalid credentials' });
    assert.match(await browser.snapshot(), /Invalid credentials/);
  });
});

itBrowser('adapter: navigation is confined to the approved origin', async () => {
  await withBrowser({}, async ({ browser }) => {
    await assert.rejects(browser.navigate('https://example.org/'), /outside the approved QA origin/);
    await assert.rejects(browser.navigate('file:///etc/passwd'), ControlledBrowserError);
    await assert.rejects(browser.navigate('javascript:alert(1)'), ControlledBrowserError);
  });
});

itBrowser('adapter: input is a closed vocabulary (no raw selectors, no scripts, no unknown secrets)', async () => {
  await withBrowser({}, async ({ browser, app }) => {
    await browser.navigate(`${app.origin}/login`);
    await assert.rejects(browser.click({ by: 'css', value: '#e' }), /target.by must be one of/);
    await assert.rejects(browser.click({ by: 'role', role: 'script', name: 'x' }), /target.role must be one of/);
    await assert.rejects(browser.click({ by: 'text', value: 'Nothing like this' }), /No element matches/);
    await assert.rejects(browser.click({ by: 'role', role: 'textbox' }), /ambiguous \(2 matches\)/);
    await assert.rejects(browser.type({ by: 'label', value: 'Password*' }, { secretName: 'ANTHROPIC_API_KEY' }), /secretName must be one of/);
    await assert.rejects(browser.type({ by: 'label', value: 'Password*' }, { text: 'x'.repeat(500) }), /Provide text/);
    await assert.rejects(browser.pressKey('Control+Alt+Delete'), /key must be one of/);
    assert.equal(typeof browser.evaluate, 'undefined', 'no arbitrary evaluation API exists');
  });
});

itBrowser('adapter: screenshots are masked, named safely and disabled once credentials are on screen or after login', async () => {
  await withBrowser({}, async ({ browser, app, outDir }) => {
    await browser.navigate(`${app.origin}/login`);
    assert.match(await browser.screenshot('login-initial.png'), /screenshots\/login-initial.png/);
    assert.ok(fs.existsSync(path.join(outDir, 'screenshots', 'login-initial.png')));
    await assert.rejects(browser.screenshot('../../escape.png'), /name must match/);
    await browser.type({ by: 'label', value: 'Email/Username*' }, { secretName: 'QA_ADMIN_EMAIL' });
    await assert.rejects(browser.screenshot('x.png'), /credentials are on screen/);
    await browser.type({ by: 'label', value: 'Password*' }, { secretName: 'QA_ADMIN_PASSWORD' });
    await browser.click({ by: 'role', role: 'button', name: 'Log In' });
    await browser.waitFor({ text: 'Signed in as admin' });
    await browser.navigate(`${app.origin}/dashboard`);
    await assert.rejects(browser.screenshot('dash.png'), /disabled after authentication/);
  });
});

itBrowser('adapter: the action budget is enforced', async () => {
  await withBrowser({ maxActions: 2 }, async ({ browser, app }) => {
    await browser.navigate(`${app.origin}/login`);
    await browser.getState();
    await assert.rejects(browser.snapshot(), /action budget exhausted \(2\)/);
  });
});

itBrowser('adapter: starts from an empty isolated context (no cookies or storage carried over)', async () => {
  await withBrowser({}, async ({ browser, app }) => {
    await browser.navigate(`${app.origin}/login`);
    assert.deepEqual(await browser.context.cookies(), []);
  });
});

for (const mode of ['controlled-adapter', 'playwright-mcp']) {
  itBrowser(`${mode}: real MCP handshake, tool discovery, navigation and login-page identity`, async () => {
    const app = await startLoginApp();
    try {
      const r = await probeBrowserMode({ mode, loginUrl: `${app.origin}/login`, outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-mcp-')), channel: mode === 'playwright-mcp' ? (channel || 'chrome') : channel });
      assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1));
      assert.ok(r.checks.some((c) => /login page identity/.test(c.name) && c.status === 'PASS'));
    } finally {
      await app.close();
    }
  });

  itBrowser(`${mode}: a tunnel warning interstitial is detected and dismissed`, async () => {
    const app = await startLoginApp({ tunnelWarning: true });
    try {
      const r = await probeBrowserMode({ mode, loginUrl: `${app.origin}/login`, outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-mcp-')), channel: mode === 'playwright-mcp' ? (channel || 'chrome') : channel });
      assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1));
      assert.ok(r.checks.some((c) => /tunnel warning/.test(c.name) && /dismissed/.test(c.detail)));
    } finally {
      await app.close();
    }
  });
}
