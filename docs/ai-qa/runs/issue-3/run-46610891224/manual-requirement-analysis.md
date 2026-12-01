# Requirement analysis

Issue #3 · run 46610891224 · commit c0b0c34 · module Login · environment QA

## REQ-LOGIN-001 — Login page displays the required controls (P1)

The login page presents an Email/Username* textbox, a Password* textbox and a Log In button.

Source: issue — Acceptance criterion 1

Acceptance criteria:
- **AC-LOGIN-001-1** The login page displays an Email/Username* textbox, a Password* textbox and a Log In button.

## REQ-LOGIN-002 — Blank credentials are rejected with required-field validation (P1)

Submitting blank credentials keeps the login page visible and shows visible required-field validation feedback. Exact message wording is not specified.

Source: issue — Acceptance criterion 2

Acceptance criteria:
- **AC-LOGIN-002-1** Submitting the login form with blank credentials keeps the login page visible and shows visible required-field validation feedback.

## REQ-LOGIN-003 — Valid QA admin credentials reach the dashboard (P0)

Valid QA admin credentials reach the configured admin dashboard, show authenticated navigation and the login form is no longer shown. The dashboard path is environment configuration.

Source: issue — Acceptance criterion 3

Acceptance criteria:
- **AC-LOGIN-003-1** Submitting valid QA admin credentials reaches the configured admin dashboard, shows authenticated navigation and no longer shows the login form.

## REQ-LOGIN-004 — Known admin identifier with an incorrect password is rejected (P1)

A known QA admin identifier with an incorrect password keeps the login page visible, shows visible authentication failure feedback and exposes no authenticated navigation. Exact wording is not specified.

Source: issue — Acceptance criterion 4

Acceptance criteria:
- **AC-LOGIN-004-1** A known QA admin identifier with an incorrect password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated dashboard navigation.

## REQ-LOGIN-005 — Unregistered identifier is rejected (P1)

An unregistered synthetic identifier with a password keeps the login page visible, shows visible authentication failure feedback and exposes no authenticated navigation. Whether feedback must be identical to the known-user case is unspecified; no defect for a difference.

Source: issue — Acceptance criterion 5

Acceptance criteria:
- **AC-LOGIN-005-1** An unregistered synthetic identifier with a password keeps the login page visible, shows visible authentication failure feedback and does not expose authenticated navigation.

