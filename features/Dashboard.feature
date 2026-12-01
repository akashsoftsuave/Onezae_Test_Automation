Feature: Onezae Admin dashboard
  As an admin user
  I want the dashboard to load after signing in
  So that I can review current rides and operations

  @Regression @DASH_001 @Dashboard @P0 
  Scenario: Load the dashboard after admin login
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the dashboard heading should be visible
    And all dashboard KPI cards should be visible
    And the displayed dashboard KPI values should be initialized to zero
    And the live driver map should be visible
    And the Live Rides panel should be visible
    And dashboard loading and application errors should not be visible

  @Regression @DASH_002 @Dashboard @P1 
  Scenario: Show all sidebar navigation modules
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then all seven sidebar navigation modules should be visible without duplicates or overlap

  @Regression @DASH_003 @Dashboard @P0 
  Scenario: Display the Active Rides KPI card
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Active Rides KPI card should show its label, icon, and a non-negative integer count

  @Regression @DASH_004 @Dashboard @P0 
  Scenario: Display the Completed Rides KPI card
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Completed Rides KPI card should show its label, icon, and a non-negative integer count

  @Regression @DASH_005 @Dashboard @P0 
  Scenario: Display the Online Drivers KPI card
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Online Drivers KPI card should show its label, icon, and a non-negative integer count

  @Regression @DASH_006 @Dashboard @P1 
  Scenario: Display the Scheduled Rides KPI card
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Scheduled Rides KPI card should show its label, icon, and a non-negative integer count

  @Regression @DASH_007 @Dashboard @P0 
  Scenario: Display the Revenue KPI card
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Revenue KPI card should show its label, icon, and formatted monetary amount

  @Regression @DASH_007 @Dashboard @P0 
  Scenario: Display the Admin Profile section
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Admin Profile section should show the avatar, role, and name

  @Regression @DASH_008 @Dashboard @P1 
  Scenario: Display the Notifications control
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Notifications control should be visible, enabled, and not overlap the profile

  @Regression @DASH_009 @Dashboard @P0 
  Scenario: Display the Live Rides panel
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    Then the Live Rides panel should show navigation and ride content without overlapping the map

  @Regression @DASH_010 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Open the All Status map filter
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "status" filter on the live driver map
    Then the "status" filter should show selectable options

  @Regression @DASH_011 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Display unique non-empty status filter options
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "status" filter on the live driver map
    Then the "status" filter options should be visible, enabled, non-empty, and unique

  @Regression @DASH_012 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Select a status map filter option
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I select an available option from the "status" filter on the live driver map
    Then the selected option should appear in the "status" map filter

  @Regression @DASH_013 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Open the All Ride Types map filter
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "ride type" filter on the live driver map
    Then the "ride type" filter should show selectable options

  @Regression @DASH_014 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Display unique non-empty ride type filter options
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "ride type" filter on the live driver map
    Then the "ride type" filter options should be visible, enabled, non-empty, and unique

  @Regression @DASH_015 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Select a ride type map filter option
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I select an available option from the "ride type" filter on the live driver map
    Then the selected option should appear in the "ride type" map filter

  @Regression @DASH_016 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Open the All Zones map filter
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "zone" filter on the live driver map
    Then the "zone" filter should show selectable options

  @Regression @DASH_017 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Display unique non-empty zone filter options
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the "zone" filter on the live driver map
    Then the "zone" filter options should be visible, enabled, non-empty, and unique

  @Regression @DASH_018 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Select a zone map filter option
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I select an available option from the "zone" filter on the live driver map
    Then the selected option should appear in the "zone" map filter

  @Regression @DASH_019 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Activate the live map Zoom In control
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I activate the live map Zoom In control
    Then the live driver map should remain visible after zoom activation

  @Regression @DASH_020 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Activate the live map Zoom Out control
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I activate the live map Zoom Out control
    Then the live driver map should remain visible after zoom activation

  @Regression @DASH_061 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Navigate to My Profile from the Admin Profile control
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the Admin Profile control
    Then the My Profile page should show the authenticated administrator's information

  @Regression @DASH_062 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Open the Notifications panel
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open the Notifications panel
    Then the Notifications panel should show notifications or an empty state

  @Regression @DASH_063 @Dashboard @P1 @SensitiveArtifacts
  Scenario: Navigate to All Rides from the Live Rides panel
    Given the application URL is configured
    And QA email credentials are configured
    When I open the admin login page
    And I authenticate with the QA email and password once
    And I open the configured admin dashboard
    When I open All Rides from the Live Rides panel
    Then the All Rides page should show its ride listing or an empty state

