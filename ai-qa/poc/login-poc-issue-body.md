### Target module

Login

### Feature description

Verify the OneZae Admin Panel login behaviour in the QA environment as a proof of concept of the AI QA workflow. The admin user signs in with an e-mail/username and password at /login.

### Acceptance criteria

- The login page displays an Email/Username* textbox, a Password* textbox and a Log In button.
- Submitting the login form with blank credentials keeps the login page visible and shows visible required-field validation feedback.
- Submitting valid QA admin credentials reaches the configured admin dashboard, shows authenticated navigation and no longer shows the login form.
- Submitting a known QA admin identifier with an incorrect password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated dashboard navigation.
- Submitting an unregistered synthetic identifier with a password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated navigation.

### Requirement document references

ai-qa/requirements/login-module.md

### Application flow references

ai-qa/requirements/login-flow.md

### Environment

QA

### Testing scope

Login module only, exactly the five acceptance criteria above (proof of concept limit: five scenarios). No data is created, edited or deleted. Password reset, MFA, lock-out and other modules are out of scope.

### Expected deliverables

- Requirement analysis and manual test cases
- Manual execution results with evidence
- Defect report (if any defect is found)
- Automation coverage mapping against the existing Login automation (new or extended scripts only where coverage is missing)
- Independent quality review
