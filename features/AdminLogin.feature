@Login
Feature: Admin login

  @LOGIN-001
  Scenario: Login page displays the required controls
    Given the admin opens the login page
    Then the login page shows the email or username field, the password field and the Log In button

  @LOGIN-002
  Scenario: Blank credentials are rejected with required-field validation
    Given the admin opens the login page
    When the admin submits the login form without entering credentials
    Then the login page remains with required-field validation feedback

  @LOGIN-003
  Scenario: Valid QA admin credentials reach the dashboard
    Given the admin opens the login page
    When the admin signs in with the QA admin credentials
    Then the admin dashboard is shown with authenticated navigation and no login form

  @LOGIN-004
  Scenario: Known admin identifier with an incorrect password is rejected
    Given the admin opens the login page
    When the admin signs in with the QA admin identifier and an incorrect password
    Then the login page remains with authentication failure feedback and no authenticated navigation

  @LOGIN-005
  Scenario: Unregistered identifier is rejected
    Given the admin opens the login page
    When the admin signs in with an unregistered identifier and a password
    Then the login page remains with authentication failure feedback and no authenticated navigation
