const { expect } = require('@playwright/test');
const { clickWhenReady, fillWhenReady } = require('../utils/actions');
const { waitForAppReady, waitForVisible } = require('../utils/Waiter');
const DataGenerator = require('../utils/DataGenerator');

const NAVIGATION_TIMEOUT_MS = 30000;
const FEEDBACK_TIMEOUT_MS = 15000;

class AdminLoginPage {
  constructor(page) {
    this.page = page;
    this.emailInput = page.getByRole('textbox', { name: 'Email/Username*' });
    this.passwordInput = page.getByRole('textbox', { name: 'Password*' });
    this.logInButton = page.getByRole('button', { name: 'Log In', exact: true });
    this.emailRequiredMessage = page.getByText('Enter your email or username', { exact: true });
    this.authFailureAlert = page
      .getByRole('alert')
      .filter({ hasText: /invalid email\/username or password/i });
    this.dashboardLink = page.getByRole('link', { name: 'Dashboard' });
    this.tunnelContinueButton = page.getByRole('button', { name: 'Continue' });
  }

  async open() {
    const base = process.env.BASE_URL;
    if (!base) throw new Error('BASE_URL must be configured');
    await this.page.goto(new URL('/login', base).href, { waitUntil: 'domcontentloaded' });
    await waitForAppReady(this.page, NAVIGATION_TIMEOUT_MS);
    // Environment plumbing: a developer-tunnel interstitial may precede the login form.
    await this.emailInput.or(this.tunnelContinueButton).first().waitFor({ state: 'visible', timeout: NAVIGATION_TIMEOUT_MS });
    if (await this.tunnelContinueButton.isVisible()) {
      await this.tunnelContinueButton.click();
    }
    await waitForVisible(this.emailInput, NAVIGATION_TIMEOUT_MS);
  }

  async expectLoginFormVisible() {
    await expect(this.emailInput).toBeVisible();
    await expect(this.passwordInput).toBeVisible();
    await expect(this.logInButton).toBeVisible();
  }

  async submitBlankCredentials() {
    await clickWhenReady(this.logInButton);
  }

  async signInWithAdminCredentials() {
    await this.signIn(process.env.QA_ADMIN_EMAIL, process.env.QA_ADMIN_PASSWORD);
  }

  async signInWithAdminEmailAndWrongPassword() {
    await this.signIn(process.env.QA_ADMIN_EMAIL, DataGenerator.shortUnique('wrong-'));
  }

  async signInWithUnregisteredIdentifier() {
    const identifier = `${DataGenerator.shortUnique('unregistered-')}@example.invalid`;
    await this.signIn(identifier, DataGenerator.shortUnique('pw-'));
  }

  async signIn(identifier, password) {
    if (!identifier || !password) throw new Error('Sign-in values must be provided');
    await fillWhenReady(this.emailInput, identifier);
    await fillWhenReady(this.passwordInput, password);
    await clickWhenReady(this.logInButton);
  }

  async expectRequiredFieldValidation() {
    await expect(this.emailRequiredMessage).toBeVisible({ timeout: FEEDBACK_TIMEOUT_MS });
    await this.expectStillOnLoginPage();
  }

  async expectAuthenticationFailure() {
    await expect(this.authFailureAlert.first()).toBeVisible({ timeout: FEEDBACK_TIMEOUT_MS });
    await this.expectStillOnLoginPage();
    await expect(this.dashboardLink).toHaveCount(0);
  }

  async expectStillOnLoginPage() {
    await expect(this.page).toHaveURL(/\/login/);
    await expect(this.emailInput).toBeVisible();
    await expect(this.logInButton).toBeVisible();
  }

  async expectDashboardReached() {
    const landingPath = process.env.ADMIN_LANDING_PATH;
    if (!landingPath) throw new Error('ADMIN_LANDING_PATH must be configured');
    await expect(this.page).toHaveURL((url) => url.pathname.startsWith(landingPath), { timeout: NAVIGATION_TIMEOUT_MS });
    await expect(this.dashboardLink).toBeVisible({ timeout: NAVIGATION_TIMEOUT_MS });
    await expect(this.emailInput).toHaveCount(0);
    await expect(this.logInButton).toHaveCount(0);
  }
}

module.exports = AdminLoginPage;
