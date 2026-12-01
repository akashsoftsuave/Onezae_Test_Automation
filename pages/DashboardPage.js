const { expect } = require('@playwright/test');

const SUMMARY_CARDS = {
  'Active Rides': '\\d+',
  'Completed Rides': '\\d+',
  'Online Drivers': '\\d+',
  'Scheduled Rides': '\\d+',
  Revenue: '\\$\\s?[\\d,]+(\\.\\d{2})?'
};

class DashboardPage {
  constructor(page) {
    this.page = page;
    this.mainContent = page.getByRole('main');
    this.welcomeGreeting = page.getByText(/^Hi\s/);
    this.welcomeMessage = page.getByText('Welcome back!');
    this.profileLink = page.getByRole('link', { name: 'Open my profile' });
    this.notificationButton = page.getByRole('button', { name: /unread notifications/ });
    this.sidebarNavigation = page.getByRole('navigation');
    this.sidebarLinks = [
      page.getByRole('link', { name: 'Dashboard' }),
      page.getByRole('link', { name: 'Rides', exact: true }),
      page.getByRole('link', { name: 'Scheduled Rides' }),
      page.getByRole('link', { name: 'Customers' }),
      page.getByRole('link', { name: 'Payments' }),
      page.getByRole('link', { name: 'Reports' })
    ];
    this.liveDriverMapTitle = page.getByText('Live Driver Map', { exact: true });
    this.liveDriverMapDescription = page.getByText('Real-time driver locations and active riders');
    this.mapUnavailableMessage = page.getByText('Map unavailable');
    // Rendered map surface (canvas or a region labelled as a map) as the alternative to the fallback message.
    this.renderedMap = page.getByRole('region', { name: /map/i }).or(page.locator('canvas'));
    this.mapOrFallback = this.renderedMap.first().or(this.mapUnavailableMessage);
    this.mapConfigurationHint = page.getByText(/Everything else on this page still works/);
    this.connectionStatus = page.getByText(/^(Connected|Connecting|Reconnecting|Disconnected|Offline|Live)/);
    this.comboboxes = page.getByRole('combobox');
    this.filterOptions = page.getByRole('option');
    // Filters are positional (Status, Zone, Ride Type): their text changes once an option is selected.
    this.statusFilter = this.comboboxes.nth(0);
    this.zoneFilter = this.comboboxes.nth(1);
    this.rideTypeFilter = this.comboboxes.nth(2);
    this.liveRidesTitle = page.getByText('Live Rides', { exact: true });
    this.viewAllButton = page.getByRole('button', { name: 'View All' });
    this.noRecentActivityHeading = page.getByRole('heading', { name: 'No recent activity' });
    this.noRecentActivityHint = page.getByText('Ride status changes will show up here as they happen.');
    // Live ride entries are list items inside the main content; the alternative is the empty state heading.
    this.liveRideEntries = this.mainContent.getByRole('listitem');
    this.ridesOrEmptyState = this.liveRideEntries.first().or(this.noRecentActivityHeading);
    this.allRidesHeading = page.getByRole('heading', { name: 'All Rides', level: 1 });
  }

  async expectDashboardLoaded() {
    const landingPath = process.env.ADMIN_LANDING_PATH || '/dashboard';
    await this.page.waitForURL((url) => url.pathname.startsWith(landingPath), { timeout: 30000 });
    await expect(this.welcomeMessage).toBeVisible();
  }

  async expectHeaderElements() {
    await expect(this.welcomeGreeting).toBeVisible();
    await expect(this.welcomeMessage).toBeVisible();
    await expect(this.profileLink).toBeVisible();
    await expect(this.notificationButton).toBeVisible();
  }

  async expectSidebarNavigation() {
    await expect(this.sidebarNavigation).toBeVisible();
    for (const link of this.sidebarLinks) {
      await expect(link).toBeVisible();
    }
  }

  async expectSummaryCardsWithValidValues() {
    await expect(this.mainContent).toBeVisible();
    for (const [label, valuePattern] of Object.entries(SUMMARY_CARDS)) {
      await expect(this.mainContent).toContainText(new RegExp(`${label}\\s*:?\\s*${valuePattern}`));
    }
  }

  async expectLiveDriverMapSection() {
    await expect(this.liveDriverMapTitle).toBeVisible();
    await expect(this.liveDriverMapDescription).toBeVisible();
  }

  async expectMapOrMeaningfulFallback() {
    await expect(this.mapOrFallback).toBeVisible();
    if (await this.mapUnavailableMessage.isVisible()) {
      await expect(this.mapConfigurationHint).toBeVisible();
    }
  }

  async expectConnectionStatusIndicator() {
    await expect(this.connectionStatus.first()).toBeVisible();
  }

  async expectRestOfDashboardAvailable() {
    await expect(this.statusFilter).toBeVisible();
    await expect(this.zoneFilter).toBeVisible();
    await expect(this.rideTypeFilter).toBeVisible();
    await expect(this.liveRidesTitle).toBeVisible();
    await this.expectSummaryCardsWithValidValues();
  }

  async selectFromStatusFilter() {
    await this.selectOptionFromFilter(this.statusFilter, 'All Status');
  }

  async selectFromZoneFilter() {
    await this.selectOptionFromFilter(this.zoneFilter, 'All Zones');
  }

  async selectFromRideTypeFilter() {
    await this.selectOptionFromFilter(this.rideTypeFilter, 'All Ride Types');
  }

  async selectOptionFromFilter(filter, defaultLabel) {
    await expect(filter).toBeVisible();
    await filter.click();
    await expect(this.filterOptions.first()).toBeVisible();
    const optionCount = await this.filterOptions.count();
    expect(optionCount).toBeGreaterThan(0);
    const target = optionCount > 1 ? this.filterOptions.nth(1) : this.filterOptions.first();
    const label = (await target.textContent()).trim();
    await target.click();
    await expect(this.filterOptions.first()).toBeHidden();
    if (optionCount > 1) {
      await expect(this.comboboxes.filter({ hasText: label })).toBeVisible();
    } else {
      await expect(this.comboboxes.filter({ hasText: defaultLabel })).toBeVisible();
    }
    await expect(this.liveRidesTitle).toBeVisible();
  }

  async expectLiveRidesSection() {
    await expect(this.liveRidesTitle).toBeVisible();
    await expect(this.viewAllButton).toBeVisible();
    await expect(this.viewAllButton).toBeEnabled();
  }

  async expectEmptyStateWhenNoRideActivity() {
    await expect(this.ridesOrEmptyState).toBeVisible();
    if (await this.noRecentActivityHeading.isVisible()) {
      await expect(this.noRecentActivityHint).toBeVisible();
    }
  }

  async openViewAll() {
    await this.viewAllButton.click();
  }

  async expectRidesPageOpened() {
    await expect(this.allRidesHeading).toBeVisible();
  }
}

module.exports = DashboardPage;
