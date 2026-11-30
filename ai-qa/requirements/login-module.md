# OneZae Admin Panel — Login module requirements (proof-of-concept scope)

Status: **derived from the acceptance criteria of the proof-of-concept issue.** This file is a *reference for the AI QA
workflow*; it is not an approved product specification. Items marked **CLARIFICATION REQUIRED** must be confirmed by
Product / BA before an application defect can be raised against them.

Application: OneZae Admin Panel · Environment: QA only · Page: `/login`

| ID | Behaviour |
|---|---|
| LOGIN-R1 | The login page presents an **Email/Username\*** textbox, a **Password\*** textbox and a **Log In** button. |
| LOGIN-R2 | Submitting the form with empty credentials does not sign the user in; the login page stays visible and the user sees **visible required-field validation feedback**. |
| LOGIN-R3 | Submitting a valid QA admin e-mail and password signs the user in: the browser reaches the configured admin dashboard, authenticated navigation is shown and the login form is no longer shown. |
| LOGIN-R4 | Submitting a known QA admin identifier with an **incorrect password** does not sign the user in; the login page stays visible, **visible authentication-failure feedback** is shown and authenticated dashboard navigation is not available. |
| LOGIN-R5 | Submitting an **unregistered identifier** with any password does not sign the user in; the login page stays visible, **visible authentication-failure feedback** is shown and authenticated navigation is not available. |

## CLARIFICATION REQUIRED

- The exact wording of validation and failure messages is not specified; testers verify that *a visible message
  communicating the condition* appears, not specific text.
- Whether authentication-failure feedback must be identical for a known user with a wrong password (R4) and for an
  unregistered identifier (R5) — e.g. to avoid user enumeration — is not specified. Do not raise a defect for a
  difference between the two.
- The dashboard path after sign-in is environment configuration (`ADMIN_LANDING_PATH`); the requirement is "the
  configured admin dashboard", not a literal URL.

## Test data policy

Valid credentials are referenced **by name only** (`QA_ADMIN_EMAIL`, `QA_ADMIN_PASSWORD`). Negative cases use synthetic
values (for example an `@example.invalid` identifier and a random wrong password). No data is created, edited or deleted.

## Out of scope

Password reset, MFA, session timeout, rate limiting/lock-out, other admin modules, mobile apps, API-level testing.
