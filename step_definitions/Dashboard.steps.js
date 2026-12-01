const { When, Then } = require('@cucumber/cucumber');

When('I open the configured admin dashboard', async function () {
  await this.dashboardPage.openDashboard(this.scenarioContext.get('adminLandingUrl'));
});

Then('the dashboard heading should be visible', async function () {
  await this.dashboardPage.expectDashboardHeadingVisible();
});

Then('the Active Rides KPI card should show its label, icon, and a non-negative integer count', async function () {
  await this.dashboardPage.expectActiveRidesKpiVisible();
});

Then('the Completed Rides KPI card should show its label, icon, and a non-negative integer count', async function () {
  await this.dashboardPage.expectCompletedRidesKpiVisible();
});

Then('the Online Drivers KPI card should show its label, icon, and a non-negative integer count', async function () {
  await this.dashboardPage.expectOnlineDriversKpiVisible();
});

Then('the Scheduled Rides KPI card should show its label, icon, and a non-negative integer count', async function () {
  await this.dashboardPage.expectScheduledRidesKpiVisible();
});

Then('the Revenue KPI card should show its label, icon, and formatted monetary amount', async function () {
  await this.dashboardPage.expectRevenueKpiVisible();
});

Then('the Admin Profile section should show the avatar, role, and name', async function () {
  await this.dashboardPage.expectAdminProfileVisible();
});

When('I open the Admin Profile control', async function () {
  await this.dashboardPage.openAdminProfile();
});

Then('the My Profile page should show the authenticated administrator\'s information', async function () {
  await this.dashboardPage.expectAuthenticatedAdminProfileData();
});

Then('the Notifications control should be visible, enabled, and not overlap the profile', async function () {
  await this.dashboardPage.expectNotificationsControlVisible();
});

When('I open the Notifications panel', async function () {
  await this.dashboardPage.openNotificationsPanel();
});

Then('the Notifications panel should show notifications or an empty state', async function () {
  await this.dashboardPage.expectNotificationsPanelContent();
});

Then('the Live Rides panel should show navigation and ride content without overlapping the map', async function () {
  await this.dashboardPage.expectLiveRidesPanelContentVisible();
});

When('I open All Rides from the Live Rides panel', async function () {
  await this.dashboardPage.openAllRidesFromLiveRidesPanel();
});

Then('the All Rides page should show its ride listing or an empty state', async function () {
  await this.dashboardPage.expectAllRidesContent();
});

Then('all seven sidebar navigation modules should be visible without duplicates or overlap', async function () {
  await this.dashboardPage.expectSidebarModulesVisible();
});

Then('all dashboard KPI cards should be visible', async function () {
  await this.dashboardPage.expectKpiCardsVisible();
});

Then('the displayed dashboard KPI values should be initialized to zero', async function () {
  await this.dashboardPage.expectDisplayedKpiCardsInitializedToZero();
});

Then('the live driver map should be visible', async function () {
  await this.dashboardPage.expectLiveDriverMapVisible();
});

When('I open the {string} filter on the live driver map', async function (filterName) {
  await this.dashboardPage.openMapFilter(filterName);
});

Then('the {string} filter should show selectable options', async function (filterName) {
  await this.dashboardPage.expectMapFilterOptionsValid(filterName);
});

Then('the {string} filter options should be visible, enabled, non-empty, and unique', async function (filterName) {
  await this.dashboardPage.expectMapFilterOptionsValid(filterName);
});

When('I select an available option from the {string} filter on the live driver map', async function (filterName) {
  const selectedLabel = await this.dashboardPage.selectAvailableMapFilterOption(filterName);
  this.scenarioContext.set(`${filterName}MapFilterOption`, selectedLabel);
});

Then('the selected option should appear in the {string} map filter', async function (filterName) {
  await this.dashboardPage.expectMapFilterSelectionVisible(
    this.scenarioContext.get(`${filterName}MapFilterOption`)
  );
});

When('I activate the live map Zoom In control', async function () {
  await this.dashboardPage.activateMapZoomControl('in');
});

When('I activate the live map Zoom Out control', async function () {
  await this.dashboardPage.activateMapZoomControl('out');
});

Then('the live driver map should remain visible after zoom activation', async function () {
  await this.dashboardPage.expectLiveDriverMapVisible();
});

Then('the Live Rides panel should be visible', async function () {
  await this.dashboardPage.expectLiveRidesPanelVisible();
});

Then('dashboard loading and application errors should not be visible', async function () {
  await this.dashboardPage.expectNoLoadingOrApplicationErrors();
});