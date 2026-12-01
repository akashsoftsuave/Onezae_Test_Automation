# Requirement analysis

Issue #3 · run 46619169750 · commit c0b0c34 · module Login · environment QA

## REQ-LOGIN-001 — Login page displays the required controls (P1)

The login page displays an Email/Username* textbox, a Password* textbox and a Log In button.

Source: issue — Acceptance criterion 1

Acceptance criteria:
- **AC-LOGIN-001-1** The login page displays an Email/Username* textbox, a Password* textbox and a Log In button.

## REQ-LOGIN-002 — Blank credentials are rejected with required-field validation (P1)

Submitting blank credentials keeps the login page visible and shows visible required-field validation feedback. Exact wording is not specified.

Source: issue — Acceptance criterion 2

Acceptance criteria:
- **AC-LOGIN-002-1** Blank submit keeps the login page visible and shows visible required-field validation feedback.

## REQ-LOGIN-003 — Valid QA admin credentials reach the dashboard (P1)

Valid QA admin credentials reach the configured admin dashboard, show authenticated navigation and no longer show the login form. The dashboard path is environment configuration.

Source: issue — Acceptance criterion 3

Acceptance criteria:
- **AC-LOGIN-003-1** Valid credentials reach the configured admin dashboard with authenticated navigation and no login form.

## REQ-LOGIN-004 — Known admin identifier with an incorrect password is rejected (P1)

A known QA admin identifier with an incorrect password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated navigation.

Source: issue — Acceptance criterion 4

Acceptance criteria:
- **AC-LOGIN-004-1** Wrong password keeps the login page visible with visible failure feedback and no authenticated navigation.

## REQ-LOGIN-005 — Unregistered identifier is rejected (P1)

An unregistered synthetic identifier with a password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated navigation. Whether the feedback must equal that of the wrong-password case is not specified (CLARIFICATION REQUIRED for Product/BA, not a defect).

Source: issue — Acceptance criterion 5

Acceptance criteria:
- **AC-LOGIN-005-1** Unregistered identifier keeps the login page visible with visible failure feedback and no authenticated navigation.

