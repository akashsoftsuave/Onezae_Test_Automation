const { expect } = require('@playwright/test');

/**
 * Shared Admin sign-in page object. Credentials come only from the approved QA_ADMIN_EMAIL / QA_ADMIN_PASSWORD
 * variables; they are never logged or asserted on.
 */
class SignInPage {
  constructor(page) {
    this.page = page;
    this.loginHeading = page.getByRole('heading', { name: 'Login To Your Account' });
    this.emailInput = page.getByRole('textbox', { name: /Email\/Username/ });
    this.passwordInput = page.getByRole('textbox', { name: /^Password/ });
    this.tunnelContinueButton = page.getByRole('button', { name: 'Continue' });
    this.logInButton = page.getByRole('button', { name: 'Log In' });
  }

  async openLoginPage() {
    await this.page.goto(`${process.env.BASE_URL}/login`);
    await this.dismissTunnelInterstitialIfShown();
    await expect(this.loginHeading).toBeVisible({ timeout: 20000 });
  }

  // The QA environment is served through a developer tunnel that may show a one-time "Continue" interstitial first.
  async dismissTunnelInterstitialIfShown() {
    // Short explicit wait; if neither appears, the login heading assertion in openLoginPage reports the failure.
    await this.tunnelContinueButton.or(this.loginHeading).first().waitFor({ state: 'visible', timeout: 10000 });
    if (await this.tunnelContinueButton.isVisible()) {
      await this.tunnelContinueButton.click();
    }
  }

  async signInAsAdmin() {
    await this.openLoginPage();
    await this.emailInput.fill(process.env.QA_ADMIN_EMAIL);
    await this.passwordInput.fill(process.env.QA_ADMIN_PASSWORD);
    await this.logInButton.click();
    const landingPath = process.env.ADMIN_LANDING_PATH || '/dashboard';
    await this.page.waitForURL((url) => url.pathname.startsWith(landingPath), { timeout: 30000 });
  }
}

module.exports = SignInPage;
