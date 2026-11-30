Feature: Onezae Admin Dashboard Active Rides
  As an admin user
  I want the Active Rides count to match the dispatch overview
  So that I can trust the dashboard's current ride count

  @Regression @DASH_019 @Dashboard @P1 @ActiveRides
  Scenario: Display the Active Rides count reported by the overview API
    Given the Onezae API and Admin Dashboard URLs are configured
    And QA email credentials are configured
    When I record the current Active Rides count from the admin overview API
    And I authenticate to the configured Admin Dashboard once
    Then the Active Rides KPI should match the captured API count

  @P0 @Smoke @ActiveRides @APIUI @RIDE_ACTIVE_001
  Scenario: Verify Active Rides count increases when a Rider-created ride is accepted by a Driver
    Given the Onezae API and Admin Dashboard URLs are configured
    And QA email credentials are configured
    And the QA ride dispatch test data is configured
    And the initial Admin active rides count is captured
    And a valid Rider is authenticated
    And valid serviceable pickup and drop-off locations are available
    And the configured QA Driver is eligible, online, and available for dispatch
    When the Rider creates an immediate ride
    Then the ride should be created successfully
    And the created ride should enter dispatch
    When an eligible Driver receives and accepts the ride
    Then the ride should be assigned to that Driver
    And the Driver active ride should match the created ride
    And the Admin should identify the created ride as active
    And the Admin active rides count should reflect the newly active ride
    And I authenticate to the configured Admin Dashboard once
    And I open the configured admin dashboard
    Then the Admin Dashboard Active Rides card should match the API count
    And the created test ride should be cleaned up
