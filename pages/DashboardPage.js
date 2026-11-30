const { expect } = require('@playwright/test');
const CommonPo = require('./CommonPo');

const DASHBOARD_LOAD_TIMEOUT_MS = 15000;

class DashboardPage extends CommonPo {
  constructor(page) {
    super(page);
    this.dashboardContent = page.getByRole('main');
    this.dashboardHeading = this.dashboardContent.getByText('Welcome back!', { exact: true });
    this.dashboardNavigation = page.getByRole('link', { name: 'Dashboard', exact: true });
    this.sidebarNavigation = page.getByRole('navigation');
    this.sidebarModules = [
      this.sidebarNavigation.getByRole('link', { name: 'Dashboard', exact: true }),
      this.sidebarNavigation.getByRole('button', { name: 'Rides Operations', exact: true }),
      this.sidebarNavigation.getByRole('button', { name: 'Fleets', exact: true }),
      this.sidebarNavigation.getByRole('link', { name: 'Customers', exact: true }),
      this.sidebarNavigation.getByRole('link', { name: 'Payments', exact: true }),
      this.sidebarNavigation.getByRole('link', { name: 'Reports', exact: true }),
      this.sidebarNavigation.getByRole('button', { name: 'Settings', exact: true })
    ];
    this.activeRidesKpi = this.dashboardContent.getByText('Active Rides', { exact: true });
    this.activeRidesKpiCard = this.activeRidesKpi.locator('..').locator('..');
    this.activeRidesKpiIcon = this.activeRidesKpiCard.locator('svg');
    this.activeRidesKpiCount = this.activeRidesKpi.locator('..').getByText(/^\d+$/);
    this.completedRidesKpi = this.dashboardContent.getByText('Completed Rides', { exact: true });
    this.completedRidesKpiCard = this.completedRidesKpi.locator('..').locator('..');
    this.completedRidesKpiIcon = this.completedRidesKpiCard.locator('svg');
    this.completedRidesKpiCount = this.completedRidesKpi.locator('..').getByText(/^\d+$/);
    this.revenueKpi = this.dashboardContent.getByText('Revenue', { exact: true });
    this.revenueKpiCard = this.revenueKpi.locator('..').locator('..');
    this.revenueKpiIcon = this.revenueKpiCard.locator('svg');
    this.revenueKpiAmount = this.revenueKpi.locator('..').getByText(/^\$\d{1,3}(?:,\d{3})*\.\d{2}$/);
    this.onlineDriversKpi = this.dashboardContent.getByText('Online Drivers', { exact: true });
    this.onlineDriversKpiCard = this.onlineDriversKpi.locator('..').locator('..');
    this.onlineDriversKpiIcon = this.onlineDriversKpiCard.locator('svg');
    this.onlineDriversKpiCount = this.onlineDriversKpi.locator('..').getByText(/^\d+$/);
    this.scheduledRidesKpi = this.dashboardContent.getByText('Scheduled Rides', { exact: true });
    this.scheduledRidesKpiCard = this.scheduledRidesKpi.locator('..').locator('..');
    this.scheduledRidesKpiIcon = this.scheduledRidesKpiCard.locator('svg');
    this.scheduledRidesKpiCount = this.scheduledRidesKpi.locator('..').getByText(/^\d+$/);
    this.kpiLabels = [
      this.activeRidesKpi,
      this.completedRidesKpi,
      this.onlineDriversKpi,
      this.scheduledRidesKpi,
      this.revenueKpi
    ];
    this.displayedKpiZeroValues = [
      this.activeRidesKpi.locator('..').getByText('0', { exact: true }),
      this.completedRidesKpi.locator('..').getByText('0', { exact: true }),
      this.onlineDriversKpi.locator('..').getByText('0', { exact: true }),
      this.scheduledRidesKpi.locator('..').getByText('0', { exact: true }),
      this.revenueKpi.locator('..').getByText('$0.00', { exact: true })
    ];
    this.liveDriverMapHeading = this.dashboardContent.getByText('Live Driver Map', { exact: true });
    this.liveMapRegion = page.getByRole('region', { name: /map/i });
    this.liveMapControls = page.getByText('Keyboard shortcuts', { exact: true });
    this.mapFilterControls = {
      status: page.getByText('All Status', { exact: true }),
      'ride type': page.getByText('All Ride Types', { exact: true }),
      zone: page.getByText('All Zones', { exact: true })
    };
    this.mapFilterDefaultLabels = {
      status: 'All Status',
      'ride type': 'All Ride Types',
      zone: 'All Zones'
    };
    this.mapFilterMenus = page.locator('[role="listbox"], [role="menu"]');
    this.mapFilterOptions = page.locator(
      '[role="option"], [role="menuitem"], [role="listbox"] button, [role="menu"] button'
    );
    this.dashboardButtons = this.dashboardContent.getByRole('button');
    this.mapZoomInButton = page.getByRole('button', { name: /zoom in/i });
    this.mapZoomOutButton = page.getByRole('button', { name: /zoom out/i });
    this.liveRidesHeading = this.dashboardContent.getByText('Live Rides', { exact: true });
    this.liveRidesPanel = this.liveRidesHeading.locator('..').locator('..');
    this.liveRidesViewAllButton = this.liveRidesPanel.getByRole('button', {
      name: 'View All',
      exact: true
    });
    this.liveRidesEmptyStateHeading = this.liveRidesPanel.getByRole('heading', {
      name: 'No recent activity',
      exact: true
    });
    this.liveRidesEmptyStateDescription = this.liveRidesPanel.getByText(
      'Ride status changes will show up here as they happen.',
      { exact: true }
    );
    this.liveRideEntries = this.liveRidesPanel.getByText(/^Ride #/);
    this.liveRidesContent = this.liveRidesPanel.getByText(
      /^(?:No recent activity|Ride status changes will show up here as they happen\.|Ride #.+)$/
    );
    this.adminProfile = page.getByRole('link', { name: 'Open my profile', exact: true });
    this.adminProfileAvatar = this.adminProfile.getByText(/^A$/, { exact: true });
    this.adminProfileText = this.adminProfile.getByText('Admin', { exact: true });
    this.myProfileHeading = page.getByRole('heading', { name: 'My Profile', exact: true });
    this.profileEmailAddress = page.getByText(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { exact: true });
    this.notificationsButton = page.getByRole('button', { name: 'Notifications', exact: true });
    this.notificationsIcon = this.notificationsButton.locator('svg');
    this.notificationsPanel = page.getByRole('dialog');
    this.notificationsPanelHeading = this.notificationsPanel.getByRole('heading', {
      name: 'Notifications',
      exact: true
    });
    this.notificationItems = this.notificationsPanel.getByRole('listitem');
    this.notificationsEmptyState = this.notificationsPanel.getByText(
      /no notifications|no new notifications|all caught up/i
    );
    this.allRidesHeading = page.getByRole('heading', { name: 'All Rides', exact: true });
    this.allRidesRows = page.getByRole('row');
    this.allRidesEmptyState = page.getByText(/no rides|no records|no data/i);
    this.loadingIndicators = page
      .locator('[role="progressbar"], [aria-busy="true"]')
      .filter({ visible: true });
    this.loadingMessages = page
      .getByText(/\bloading\b|\bplease wait\b/i)
      .filter({ visible: true });
    this.applicationErrorAlerts = page
      .locator('[role="alert"], [aria-live="assertive"]')
      .filter({ visible: true });
    this.applicationErrors = page
      .getByText(/^(?:error(?:\s*:|\s+).+|failed to load\b.*|unable to load\b.*|something went wrong\b.*)$/i)
      .filter({ visible: true });
  }

  async openDashboard(url) {
    await this.navigateTo(url);
    await expect(this.dashboardHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async expectDashboardHeadingVisible() {
    await expect(this.dashboardHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.dashboardNavigation).toBeVisible();
  }

  async expectActiveRidesKpiVisible() {
    await expect(this.activeRidesKpiCard).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.activeRidesKpi).toHaveText('Active Rides');
    await expect(this.activeRidesKpiIcon).toHaveCount(1);
    await expect(this.activeRidesKpiIcon).toBeVisible();
    await expect(this.activeRidesKpiCount).toBeVisible();
    await expect(this.activeRidesKpiCount).toHaveText(/^\d+$/);
  }

  async expectActiveRidesKpiCount(expectedCount) {
    expect(
      Number.isSafeInteger(expectedCount) && expectedCount >= 0,
      'Expected Active Rides count must be a non-negative integer'
    ).toBe(true);
    await expect(this.activeRidesKpiCount).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.activeRidesKpiCount, 'Dashboard Active Rides count should match the API overview')
      .toHaveText(String(expectedCount), { timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async getActiveRidesKpiCount() {
    await this.expectActiveRidesKpiVisible();
    const displayedValue = await this.activeRidesKpiCount.innerText();
    const count = Number(displayedValue.trim());
    expect(
      Number.isSafeInteger(count) && count >= 0,
      `Dashboard Active Rides count should be a non-negative integer; received "${displayedValue}"`
    ).toBe(true);
    return count;
  }

  async expectCompletedRidesKpiVisible() {
    await expect(this.completedRidesKpiCard).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.completedRidesKpi).toHaveText('Completed Rides');
    await expect(this.completedRidesKpiIcon).toHaveCount(1);
    await expect(this.completedRidesKpiIcon).toBeVisible();
    await expect(this.completedRidesKpiCount).toBeVisible();
    await expect(this.completedRidesKpiCount).toHaveText(/^\d+$/);
  }

  async expectRevenueKpiVisible() {
    await expect(this.revenueKpiCard).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.revenueKpi).toHaveText('Revenue');
    await expect(this.revenueKpiIcon).toHaveCount(1);
    await expect(this.revenueKpiIcon).toBeVisible();
    await expect(this.revenueKpiAmount).toBeVisible();
    await expect(this.revenueKpiAmount).toHaveText(/^\$\d{1,3}(?:,\d{3})*\.\d{2}$/);
  }

  async expectAdminProfileVisible() {
    await expect(this.adminProfile).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.adminProfileAvatar).toBeVisible();
    await expect(this.adminProfileText).toHaveCount(2);
    await expect(this.adminProfileText.nth(0)).toHaveText('Admin');
    await expect(this.adminProfileText.nth(1)).toHaveText('Admin');
  }

  async openAdminProfile() {
    await expect(this.adminProfile).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.adminProfile).toBeEnabled();
    const profileHref = await this.adminProfile.getAttribute('href');
    expect(profileHref, 'Admin Profile should expose its destination').toBeTruthy();
    const currentUrl = new URL(this.page.url());
    const profileUrl = new URL(profileHref, currentUrl);
    expect(profileUrl.origin).toBe(currentUrl.origin);

    await this.adminProfile.click();
    await expect(this.page).toHaveURL((url) =>
      url.origin === profileUrl.origin && url.pathname === profileUrl.pathname
    );
    await expect(this.myProfileHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async expectAuthenticatedAdminProfileData() {
    const qaEmail = process.env.QA_ADMIN_EMAIL;
    expect(qaEmail, 'QA_ADMIN_EMAIL must be configured').toBeTruthy();
    await expect(this.myProfileHeading).toBeVisible();
    await expect(this.profileEmailAddress).toHaveText(qaEmail);
  }

  async expectNotificationsControlVisible() {
    await expect(this.notificationsButton).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.notificationsButton).toBeEnabled();
    await expect(this.notificationsButton).toHaveAccessibleName('Notifications');
    await expect(this.notificationsIcon).toHaveCount(1);
    await expect(this.notificationsIcon).toBeVisible();

    const [profileBounds, notificationBounds] = await Promise.all([
      this.adminProfile.boundingBox(),
      this.notificationsButton.boundingBox()
    ]);
    expect(profileBounds).toBeTruthy();
    expect(notificationBounds).toBeTruthy();
    const overlaps = profileBounds.x < notificationBounds.x + notificationBounds.width &&
      profileBounds.x + profileBounds.width > notificationBounds.x &&
      profileBounds.y < notificationBounds.y + notificationBounds.height &&
      profileBounds.y + profileBounds.height > notificationBounds.y;
    expect(overlaps, 'Notification control should not overlap the profile section').toBe(false);
  }

  async openNotificationsPanel() {
    await expect(this.notificationsButton).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.notificationsButton).toBeEnabled();
    await this.notificationsButton.click();
    await expect(this.notificationsPanel).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.notificationsPanelHeading).toBeVisible();
  }

  async expectNotificationsPanelContent() {
    await expect(this.notificationsPanel).toBeVisible();
    if (await this.notificationsEmptyState.isVisible()) {
      await expect(this.notificationsEmptyState).toBeVisible();
    } else {
      await expect(this.notificationItems.first()).toBeVisible();
    }
  }

  async expectLiveRidesPanelContentVisible() {
    await expect(this.liveRidesPanel).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.liveRidesHeading).toHaveText('Live Rides');
    await expect(this.liveRidesViewAllButton).toBeVisible();
    await expect(this.liveRidesViewAllButton).toBeEnabled();
    await expect(this.liveRidesContent.first()).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });

    if (await this.liveRidesEmptyStateHeading.isVisible()) {
      await expect(this.liveRidesEmptyStateDescription).toBeVisible();
    } else {
      await expect(this.liveRideEntries.first()).toBeVisible();
    }

    const [panelBounds, mapBounds] = await Promise.all([
      this.liveRidesPanel.boundingBox(),
      this.liveMapRegion.boundingBox()
    ]);
    expect(panelBounds).toBeTruthy();
    expect(mapBounds).toBeTruthy();
    const overlaps = panelBounds.x < mapBounds.x + mapBounds.width &&
      panelBounds.x + panelBounds.width > mapBounds.x &&
      panelBounds.y < mapBounds.y + mapBounds.height &&
      panelBounds.y + panelBounds.height > mapBounds.y;
    expect(overlaps, 'Live Rides panel should not overlap the map').toBe(false);
  }

  async openAllRidesFromLiveRidesPanel() {
    await expect(this.liveRidesPanel).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.liveRidesViewAllButton).toBeVisible();
    await expect(this.liveRidesViewAllButton).toBeEnabled();
    const currentUrl = new URL(this.page.url());

    await this.liveRidesViewAllButton.click();
    await expect(this.page).toHaveURL((url) =>
      url.origin === currentUrl.origin && url.pathname !== currentUrl.pathname
    );
    await expect(this.allRidesHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async expectAllRidesContent() {
    await expect(this.allRidesHeading).toBeVisible();
    if (await this.allRidesEmptyState.isVisible()) {
      await expect(this.allRidesEmptyState).toBeVisible();
    } else {
      await expect(this.allRidesRows.nth(1)).toBeVisible();
    }
  }

  async expectOnlineDriversKpiVisible() {
    await expect(this.onlineDriversKpiCard).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.onlineDriversKpi).toHaveText('Online Drivers');
    await expect(this.onlineDriversKpiIcon).toHaveCount(1);
    await expect(this.onlineDriversKpiIcon).toBeVisible();
    await expect(this.onlineDriversKpiCount).toBeVisible();
    await expect(this.onlineDriversKpiCount).toHaveText(/^\d+$/);
  }

  async expectScheduledRidesKpiVisible() {
    await expect(this.scheduledRidesKpiCard).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.scheduledRidesKpi).toHaveText('Scheduled Rides');
    await expect(this.scheduledRidesKpiIcon).toHaveCount(1);
    await expect(this.scheduledRidesKpiIcon).toBeVisible();
    await expect(this.scheduledRidesKpiCount).toBeVisible();
    await expect(this.scheduledRidesKpiCount).toHaveText(/^\d+$/);
  }

  async expectSidebarModulesVisible() {
    await expect(this.sidebarNavigation).toBeVisible();
    const moduleCounts = await Promise.all(this.sidebarModules.map(async (module) => {
      await expect(module).toHaveCount(1);
      await expect(module).toBeVisible();
      return module.count();
    }));
    expect(moduleCounts.reduce((total, count) => total + count, 0)).toBe(7);

    const moduleBounds = await Promise.all(
      this.sidebarModules.map((module) => module.boundingBox())
    );
    expect(moduleBounds.every(Boolean)).toBe(true);

    for (let firstIndex = 0; firstIndex < moduleBounds.length; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < moduleBounds.length; secondIndex += 1) {
        const first = moduleBounds[firstIndex];
        const second = moduleBounds[secondIndex];
        const overlaps = first.x < second.x + second.width &&
          first.x + first.width > second.x &&
          first.y < second.y + second.height &&
          first.y + first.height > second.y;
        expect(overlaps, 'Sidebar module items should not overlap').toBe(false);
      }
    }
  }

  async expectKpiCardsVisible() {
    await Promise.all(
      this.kpiLabels.map((label) =>
        expect(label).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS })
      )
    );
  }

  async expectDisplayedKpiCardsInitializedToZero() {
    await this.expectKpiCardsVisible();
    await Promise.all(this.displayedKpiZeroValues.map((value) =>
      expect(value).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS })
    ));
  }

  async expectLiveDriverMapVisible() {
    await expect(this.liveDriverMapHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.liveMapRegion).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(this.liveMapControls).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async openMapFilter(filterName) {
    const filter = this.mapFilterControls[filterName];
    expect(filter, `Unknown live map filter: ${filterName}`).toBeTruthy();
    await expect(filter).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(filter).toBeEnabled();
    await filter.click();
    await expect(this.mapFilterMenus.filter({ visible: true }).last()).toBeVisible();
    await expect(this.mapFilterOptions.filter({ visible: true }).first()).toBeVisible();
  }

  async expectMapFilterOptionsValid(filterName) {
    expect(this.mapFilterControls[filterName], `Unknown live map filter: ${filterName}`).toBeTruthy();
    const options = this.mapFilterOptions.filter({ visible: true });
    await expect(options.first()).toBeVisible();
    const labels = (await options.allTextContents()).map((label) => label.trim());
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.every(Boolean), 'Map filter options should have non-empty labels').toBe(true);
    expect(new Set(labels).size, 'Map filter options should not contain duplicates').toBe(labels.length);

    for (let optionIndex = 0; optionIndex < labels.length; optionIndex += 1) {
      await expect(options.nth(optionIndex)).toBeVisible();
      await expect(options.nth(optionIndex)).toBeEnabled();
    }
  }

  async selectAvailableMapFilterOption(filterName) {
    await this.openMapFilter(filterName);
    const options = this.mapFilterOptions.filter({ visible: true });
    const labels = await options.allTextContents();
    const selectedIndex = labels.findIndex((label) =>
      label.trim() !== this.mapFilterDefaultLabels[filterName]
    );
    expect(selectedIndex, 'A non-default map filter option should be available').toBeGreaterThanOrEqual(0);
    const selectedOption = options.nth(selectedIndex);
    await expect(selectedOption).toBeEnabled();
    const selectedLabel = labels[selectedIndex].trim();
    expect(selectedLabel).not.toBe('');
    await selectedOption.click();
    return selectedLabel;
  }

  async expectMapFilterSelectionVisible(selectedLabel) {
    await expect(this.dashboardButtons.filter({ hasText: selectedLabel }).first()).toBeVisible();
  }

  async activateMapZoomControl(direction) {
    const zoomButton = direction === 'in' ? this.mapZoomInButton : this.mapZoomOutButton;
    await expect(this.liveMapRegion).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
    await expect(zoomButton).toBeVisible();
    await expect(zoomButton).toBeEnabled();
    await zoomButton.click();
    await expect(this.liveMapRegion).toBeVisible();
  }

  async expectLiveRidesPanelVisible() {
    await expect(this.liveRidesHeading).toBeVisible({ timeout: DASHBOARD_LOAD_TIMEOUT_MS });
  }

  async expectNoLoadingOrApplicationErrors() {
    await expect(this.loadingIndicators).toHaveCount(0);
    await expect(this.loadingMessages).toHaveCount(0);
    await expect(this.applicationErrorAlerts).toHaveCount(0);
    await expect(this.applicationErrors).toHaveCount(0);
  }
}

module.exports = DashboardPage;