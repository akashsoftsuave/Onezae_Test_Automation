const { Given, When, Then } = require('@cucumber/cucumber');
const AdminLoginPage = require('../pages/AdminLoginPage');

Given('the application URL is configured', async function () {
  await this.pageObject(AdminLoginPage).assertApplicationUrlConfigured();
});

Given('QA email credentials are configured', async function () {
  await this.pageObject(AdminLoginPage).assertCredentialsConfigured();
});

When('I open the admin login page', async function () {
  await this.pageObject(AdminLoginPage).open();
});

Then('the Email\\/Username* textbox should be visible', async function () {
  await this.pageObject(AdminLoginPage).expectEmailInputVisible();
});

Then('the Password* textbox should be visible', async function () {
  await this.pageObject(AdminLoginPage).expectPasswordInputVisible();
});

Then('the Log In button should be visible', async function () {
  await this.pageObject(AdminLoginPage).expectLoginButtonVisible();
});

When('I submit the login form with blank credentials once', async function () {
  await this.pageObject(AdminLoginPage).submitBlankCredentials();
});

When('I authenticate with the QA email and password once', async function () {
  await this.pageObject(AdminLoginPage).authenticateWithQaCredentials();
});

When('I submit the known QA email or username with an intentionally incorrect password once', async function () {
  await this.pageObject(AdminLoginPage).submitKnownIdentifierWithIncorrectPassword();
});

When('I submit a reserved synthetic unregistered identifier and password once', async function () {
  await this.pageObject(AdminLoginPage).submitUnregisteredIdentifier();
});

Then('the admin login page should remain visible', async function () {
  await this.pageObject(AdminLoginPage).expectLoginPageVisible();
});

Then('visible required-field validation feedback should be shown', async function () {
  await this.pageObject(AdminLoginPage).expectRequiredFieldFeedback();
});

Then('visible authentication failure feedback should be shown', async function () {
  await this.pageObject(AdminLoginPage).expectAuthenticationFailureFeedback();
});

Then('the configured admin dashboard should be visible', async function () {
  await this.pageObject(AdminLoginPage).expectAdminDashboardVisible();
});

Then('authenticated navigation should be visible', async function () {
  await this.pageObject(AdminLoginPage).expectAuthenticatedNavigationVisible();
});

Then('authenticated dashboard navigation should not be visible', async function () {
  await this.pageObject(AdminLoginPage).expectAuthenticatedNavigationHidden();
});

Then('the login form should no longer be visible', async function () {
  await this.pageObject(AdminLoginPage).expectLoginFormHidden();
});
