'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { redactText } = require('../lib/sanitize');

/**
 * ControlledBrowser: the fallback browser for the manual-testing agent.
 *
 * It exposes a *closed* set of operations over one isolated Playwright page. There is no
 * arbitrary JavaScript evaluation, no shell, no file access and no raw selector input:
 * elements are addressed only through Playwright's semantic locators (role/label/text/
 * placeholder/test id), resolved server-side. Top-level navigation is confined to the approved
 * QA origins. This is exploratory-testing infrastructure; it is not a Page Object, and the
 * constructor-only-locator rule for pages/ does not apply to it.
 */

const ROLES = new Set([
  'alert', 'button', 'cell', 'checkbox', 'combobox', 'dialog', 'form', 'grid', 'heading', 'img', 'link', 'list', 'listitem',
  'menuitem', 'navigation', 'option', 'radio', 'row', 'status', 'tab', 'table', 'textbox', 'main', 'banner'
]);
const STRATEGIES = new Set(['role', 'label', 'text', 'placeholder', 'testid']);
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Space', 'Shift+Tab']);
const MAX_SNAPSHOT_CHARS = 24000;
const ACTION_TIMEOUT_MS = 8000;
const NAVIGATION_TIMEOUT_MS = 30000;

class ControlledBrowserError extends Error {}

class ControlledBrowser {
  constructor({ chromium, allowedOrigins, secrets = {}, maxActions = 120, outDir, headless = true, channel }) {
    if (!chromium) throw new ControlledBrowserError('chromium launcher is required');
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) throw new ControlledBrowserError('allowedOrigins is required');
    this.chromium = chromium;
    this.allowedOrigins = allowedOrigins;
    this.secrets = secrets; // name -> value, never returned to the caller
    this.maxActions = maxActions;
    this.outDir = outDir;
    this.headless = headless;
    this.channel = channel;
    this.actions = 0;
    this.blockedNavigations = [];
    this.state = { credentialsOnScreen: false, authenticatedSeen: false, credentialsEntered: false };
    this.browser = null;
    this.context = null;
    this.page = null;
  }

  async start() {
    this.browser = await this.chromium.launch({ headless: this.headless, ...(this.channel ? { channel: this.channel } : {}) });
    // A brand-new in-memory context per run: no storageState, no cookies carried in.
    this.context = await this.browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    this.context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    this.context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    await this.context.route('**/*', (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && !this.isAllowedUrl(request.url()) && !request.url().startsWith('about:')) {
        this.blockedNavigations.push(new URL(request.url()).origin);
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    this.page = await this.context.newPage();
    return this;
  }

  isAllowedUrl(value) {
    try {
      return this.allowedOrigins.includes(new URL(value).origin);
    } catch {
      return false;
    }
  }

  charge() {
    if (this.actions >= this.maxActions) throw new ControlledBrowserError(`Browser action budget exhausted (${this.maxActions})`);
    this.actions += 1;
  }

  resolve(target) {
    if (!target || typeof target !== 'object' || !STRATEGIES.has(target.by)) {
      throw new ControlledBrowserError('target.by must be one of role, label, text, placeholder, testid');
    }
    const exact = target.exact !== false;
    switch (target.by) {
      case 'role':
        if (!ROLES.has(target.role)) throw new ControlledBrowserError(`target.role must be one of: ${[...ROLES].join(', ')}`);
        return this.page.getByRole(target.role, target.name ? { name: String(target.name), exact } : {});
      case 'label':
        return this.page.getByLabel(String(target.value), { exact });
      case 'text':
        return this.page.getByText(String(target.value), { exact });
      case 'placeholder':
        return this.page.getByPlaceholder(String(target.value), { exact });
      default:
        return this.page.getByTestId(String(target.value));
    }
  }

  async unique(target) {
    const locator = this.resolve(target);
    const count = await locator.count();
    if (count === 0) throw new ControlledBrowserError('No element matches the target; take a snapshot and refine it');
    if (count > 1) throw new ControlledBrowserError(`Target is ambiguous (${count} matches); add role/name or exact`);
    return locator;
  }

  maskSecrets(text) {
    let output = String(text);
    for (const [name, value] of Object.entries(this.secrets)) {
      if (typeof value === 'string' && value.length >= 3) output = output.split(value).join(`<secret>${name}</secret>`);
    }
    return redactText(output, { redactPhones: false });
  }

  header() {
    const url = new URL(this.page.url() === 'about:blank' ? 'about:blank' : this.page.url());
    const shown = url.protocol.startsWith('http') ? `${url.origin}${url.pathname}` : url.href;
    return { url: shown, path: url.pathname };
  }

  async describePage() {
    const { url } = this.header();
    const title = await this.page.title();
    return `### Page\n- Page URL: ${url}\n- Page Title: ${this.maskSecrets(title)}`;
  }

  updateAuthState() {
    const { path: pathname } = this.header();
    if (this.state.credentialsEntered && pathname !== '/login' && pathname !== '/') this.state.authenticatedSeen = true;
  }

  async navigate(url) {
    this.charge();
    let parsed;
    try { parsed = new URL(url); } catch { throw new ControlledBrowserError('url is not valid'); }
    if (!this.isAllowedUrl(parsed.href)) throw new ControlledBrowserError(`Navigation to ${parsed.origin} is outside the approved QA origin`);
    await this.page.goto(parsed.href, { waitUntil: 'domcontentloaded' });
    this.state.credentialsOnScreen = false;
    this.updateAuthState();
    return this.describePage();
  }

  async snapshot() {
    this.charge();
    this.updateAuthState();
    let yaml = await this.page.locator('body').ariaSnapshot();
    yaml = this.maskSecrets(yaml);
    const truncated = yaml.length > MAX_SNAPSHOT_CHARS;
    return `${await this.describePage()}\n### Snapshot\n\`\`\`yaml\n${yaml.slice(0, MAX_SNAPSHOT_CHARS)}\n\`\`\`${truncated ? '\n(truncated)' : ''}`;
  }

  async click(target) {
    this.charge();
    const locator = await this.unique(target);
    await locator.click();
    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    this.updateAuthState();
    return `Clicked element.\n${await this.describePage()}`;
  }

  async type(target, { text, secretName, submit = false } = {}) {
    this.charge();
    let value;
    if (secretName !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(this.secrets, secretName) || !this.secrets[secretName]) {
        throw new ControlledBrowserError(`secretName must be one of: ${Object.keys(this.secrets).join(', ') || '(none configured)'}`);
      }
      value = this.secrets[secretName];
      this.state.credentialsEntered = true;
      this.state.credentialsOnScreen = true;
    } else if (typeof text === 'string' && text.length <= 200) {
      value = text;
    } else {
      throw new ControlledBrowserError('Provide text (<=200 chars) or secretName');
    }
    const locator = await this.unique(target);
    await locator.fill(value);
    if (submit) await locator.press('Enter');
    this.updateAuthState();
    return `Typed ${secretName ? `<secret>${secretName}</secret>` : `${value.length} characters`}.\n${await this.describePage()}`;
  }

  async pressKey(key) {
    this.charge();
    if (!KEYS.has(key)) throw new ControlledBrowserError(`key must be one of: ${[...KEYS].join(', ')}`);
    await this.page.keyboard.press(key);
    this.updateAuthState();
    return `Pressed ${key}.\n${await this.describePage()}`;
  }

  async waitFor({ text, textGone, timeMs } = {}) {
    this.charge();
    if (text) await this.page.getByText(String(text)).first().waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
    else if (textGone) await this.page.getByText(String(textGone)).first().waitFor({ state: 'hidden', timeout: ACTION_TIMEOUT_MS });
    else if (Number.isFinite(timeMs) && timeMs > 0 && timeMs <= 5000) await this.page.waitForTimeout(timeMs); // exploratory settle only, capped
    else throw new ControlledBrowserError('Provide text, textGone, or timeMs (<=5000)');
    this.updateAuthState();
    return `Wait satisfied.\n${await this.describePage()}`;
  }

  async verifyVisible(target) {
    this.charge();
    const locator = this.resolve(target);
    const count = await locator.count();
    let visible = false;
    if (count > 0) visible = await locator.first().isVisible();
    return `### Verification\n- Matches: ${count}\n- Visible: ${visible}\n${await this.describePage()}`;
  }

  async getState() {
    this.charge();
    this.updateAuthState();
    return `${await this.describePage()}\n- Blocked navigations: ${this.blockedNavigations.length}\n- Actions used: ${this.actions}/${this.maxActions}`;
  }

  async screenshot(name) {
    this.charge();
    if (this.state.authenticatedSeen) throw new ControlledBrowserError('Screenshots are disabled after authentication (they may contain PII); use browser_snapshot');
    if (this.state.credentialsOnScreen) throw new ControlledBrowserError('Screenshots are disabled while credentials are on screen; navigate again or use browser_snapshot');
    if (!/^[A-Za-z0-9._-]{1,80}\.png$/.test(String(name))) throw new ControlledBrowserError('name must match [A-Za-z0-9._-]+.png');
    const dir = path.join(this.outDir, 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    await this.page.screenshot({ path: file, mask: [this.page.locator('input, textarea, [contenteditable="true"]')], fullPage: false });
    return `Screenshot saved as screenshots/${name}.\n${await this.describePage()}`;
  }

  async close() {
    if (this.context) await this.context.close().catch(() => {});
    if (this.browser) await this.browser.close().catch(() => {});
    this.context = null;
    this.browser = null;
    this.page = null;
  }
}

module.exports = { ControlledBrowser, ControlledBrowserError, ROLES, STRATEGIES, KEYS };
