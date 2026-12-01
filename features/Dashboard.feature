@Dashboard
Feature: Admin Dashboard

  @DASH_001
  Scenario: Dashboard loads after login with welcome message, profile, notification and sidebar
    Given the admin is signed in to the Admin Panel
    Then the Dashboard is displayed
    And the welcome message, admin profile and notification icon are displayed
    And the sidebar navigation links are visible

  @DASH_002
  Scenario: Dashboard summary cards show valid values
    Given the admin is signed in to the Admin Panel
    Then the Active Rides, Completed Rides, Online Drivers, Scheduled Rides and Revenue cards show valid values

  @DASH_003
  Scenario: Live Driver Map section shows connection status and a fallback when the map is unavailable
    Given the admin is signed in to the Admin Panel
    Then the Live Driver Map section is displayed
    And the map or a meaningful fallback message is shown
    And the connection status indicator is displayed
    And the rest of the Dashboard remains available

  @DASH_004
  Scenario: Dashboard filters can be opened and an option selected
    Given the admin is signed in to the Admin Panel
    When the admin selects an option from the All Status filter
    And the admin selects an option from the All Zones filter
    And the admin selects an option from the All Ride Types filter
    Then the rest of the Dashboard remains available

  @DASH_005
  Scenario: Live Rides section shows its empty state and View All opens the rides page
    Given the admin is signed in to the Admin Panel
    Then the Live Rides section and View All link are displayed
    And the No recent activity message is shown when there is no ride activity
    When the admin clicks View All in the Live Rides section
    Then the rides page is displayed
