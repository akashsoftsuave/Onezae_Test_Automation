const { expect } = require('@playwright/test');

/**
 * Platform test fixture (see ai-qa/tests/fixtures/app-baseline/README in temp-project.js): a minimal, rule-compliant Page
 * Object for the local login stand-in. Locators are declared only in the constructor.
 */
class AdminLoginPage {
  constructor(page) {
    this.page = page;
    this.emailInput = page.getByLabel('Email/Username*');
    this.passwordInput = page.getByLabel('Password*');
    this.loginButton = page.getByRole('button', { name: 'Log In' });
    this.feedback = page.getByRole('alert');
    this.dashboardHeading = page.getByRole('heading', { name: 'Dashboard' });
    this.navigation = page.getByRole('link', { name: 'Customers' });
  }

  async assertApplicationUrlConfigured() {
    if (!process.env.BASE_URL) throw new Error('BASE_URL must be configured');
  }

  async assertCredentialsConfigured() {
    if (!process.env.QA_ADMIN_EMAIL || !process.env.QA_ADMIN_PASSWORD) {
      throw new Error('QA_ADMIN_EMAIL and QA_ADMIN_PASSWORD must be configured');
    }
  }

  async open() {
    await this.page.goto(`${process.env.BASE_URL}/login`);
    await this.loginButton.waitFor();
  }

  async expectEmailInputVisible() {
    await expect(this.emailInput).toBeVisible();
  }

  async expectPasswordInputVisible() {
    await expect(this.passwordInput).toBeVisible();
  }

  async expectLoginButtonVisible() {
    await expect(this.loginButton).toBeVisible();
  }

  async submitBlankCredentials() {
    await this.loginButton.click();
  }

  async authenticateWithQaCredentials() {
    await this.emailInput.fill(process.env.QA_ADMIN_EMAIL);
    await this.passwordInput.fill(process.env.QA_ADMIN_PASSWORD);
    await this.loginButton.click();
  }

  async submitKnownIdentifierWithIncorrectPassword() {
    await this.emailInput.fill(process.env.QA_ADMIN_EMAIL);
    await this.passwordInput.fill('Intentionally-Incorrect-1!');
    await this.loginButton.click();
  }

  async submitUnregisteredIdentifier() {
    await this.emailInput.fill('autoqa-unregistered@example.test');
    await this.passwordInput.fill('Intentionally-Incorrect-1!');
    await this.loginButton.click();
  }

  async expectLoginPageVisible() {
    await expect(this.loginButton).toBeVisible();
  }

  async expectRequiredFieldFeedback() {
    await expect(this.feedback).toContainText(/enter your/i);
  }

  async expectAuthenticationFailureFeedback() {
    await expect(this.feedback).toContainText(/invalid credentials/i);
  }

  async expectAdminDashboardVisible() {
    await expect(this.dashboardHeading).toBeVisible();
  }

  async expectAuthenticatedNavigationVisible() {
    await expect(this.navigation).toBeVisible();
  }

  async expectAuthenticatedNavigationHidden() {
    await expect(this.navigation).toBeHidden();
  }

  async expectLoginFormHidden() {
    await expect(this.loginButton).toBeHidden();
  }
}

module.exports = AdminLoginPage;
