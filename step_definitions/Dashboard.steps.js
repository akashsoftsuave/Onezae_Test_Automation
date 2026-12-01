const { Given, When, Then } = require('@cucumber/cucumber');
const SignInPage = require('../pages/SignInPage');
const DashboardPage = require('../pages/DashboardPage');

Given('the admin is signed in to the Admin Panel', async function () {
  await this.pageObject(SignInPage).signInAsAdmin();
});

Then('the Dashboard is displayed', async function () {
  await this.pageObject(DashboardPage).expectDashboardLoaded();
});

Then('the welcome message, admin profile and notification icon are displayed', async function () {
  await this.pageObject(DashboardPage).expectHeaderElements();
});

Then('the sidebar navigation links are visible', async function () {
  await this.pageObject(DashboardPage).expectSidebarNavigation();
});

Then('the Active Rides, Completed Rides, Online Drivers, Scheduled Rides and Revenue cards show valid values', async function () {
  await this.pageObject(DashboardPage).expectSummaryCardsWithValidValues();
});

Then('the Live Driver Map section is displayed', async function () {
  await this.pageObject(DashboardPage).expectLiveDriverMapSection();
});

Then('the map or a meaningful fallback message is shown', async function () {
  await this.pageObject(DashboardPage).expectMapOrMeaningfulFallback();
});

Then('the connection status indicator is displayed', async function () {
  await this.pageObject(DashboardPage).expectConnectionStatusIndicator();
});

Then('the rest of the Dashboard remains available', async function () {
  await this.pageObject(DashboardPage).expectRestOfDashboardAvailable();
});

When('the admin selects an option from the All Status filter', async function () {
  await this.pageObject(DashboardPage).selectFromStatusFilter();
});

When('the admin selects an option from the All Zones filter', async function () {
  await this.pageObject(DashboardPage).selectFromZoneFilter();
});

When('the admin selects an option from the All Ride Types filter', async function () {
  await this.pageObject(DashboardPage).selectFromRideTypeFilter();
});

Then('the Live Rides section and View All link are displayed', async function () {
  await this.pageObject(DashboardPage).expectLiveRidesSection();
});

Then('the No recent activity message is shown when there is no ride activity', async function () {
  await this.pageObject(DashboardPage).expectEmptyStateWhenNoRideActivity();
});

When('the admin clicks View All in the Live Rides section', async function () {
  await this.pageObject(DashboardPage).openViewAll();
});

Then('the rides page is displayed', async function () {
  await this.pageObject(DashboardPage).expectRidesPageOpened();
});
