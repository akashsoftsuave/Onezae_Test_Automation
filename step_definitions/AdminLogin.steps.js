const { Given, When, Then } = require('@cucumber/cucumber');
const AdminLoginPage = require('../pages/AdminLoginPage');

Given('the admin opens the login page', async function () {
  await this.pageObject(AdminLoginPage).open();
});

Then('the login page shows the email or username field, the password field and the Log In button', async function () {
  await this.pageObject(AdminLoginPage).expectLoginFormVisible();
});

When('the admin submits the login form without entering credentials', async function () {
  await this.pageObject(AdminLoginPage).submitBlankCredentials();
});

Then('the login page remains with required-field validation feedback', async function () {
  await this.pageObject(AdminLoginPage).expectRequiredFieldValidation();
});

When('the admin signs in with the QA admin credentials', async function () {
  await this.pageObject(AdminLoginPage).signInWithAdminCredentials();
});

Then('the admin dashboard is shown with authenticated navigation and no login form', async function () {
  await this.pageObject(AdminLoginPage).expectDashboardReached();
});

When('the admin signs in with the QA admin identifier and an incorrect password', async function () {
  await this.pageObject(AdminLoginPage).signInWithAdminEmailAndWrongPassword();
});

When('the admin signs in with an unregistered identifier and a password', async function () {
  await this.pageObject(AdminLoginPage).signInWithUnregisteredIdentifier();
});

Then('the login page remains with authentication failure feedback and no authenticated navigation', async function () {
  await this.pageObject(AdminLoginPage).expectAuthenticationFailure();
});
