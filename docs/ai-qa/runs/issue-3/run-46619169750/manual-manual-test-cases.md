# Manual test cases and execution results

Issue #3 · run 46619169750 · commit c0b0c34 · module Login · environment QA

## Test plan

**Objective:** Verify the OneZae Admin login behaviour in the QA environment.

**Scope:** Five Login scenarios from the issue; no data created, edited or deleted.

**Approach:** Execute each scenario in a real browser from a fresh navigation to /login and verify visible state through accessibility snapshots.

## Summary

| Total | PASS | FAIL | BLOCKED | NOT_EXECUTED |
|---|---|---|---|---|
| 5 | 5 | 0 | 0 | 0 |

## MTC-LOGIN-001 — Login page displays the required controls

Status: **PASS** · Priority P1 · Type ui · Requirements REQ-LOGIN-001

Preconditions:
- The QA login page is reachable

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed after the one-time tunnel Continue. | PASS |
| 2 | Inspect the form controls | An Email/Username* textbox, a Password* textbox and a Log In button are visible | Email/Username*, Password* textboxes and Log In button visible. | PASS |

**Expected result:** The login page shows the Email/Username* textbox, the Password* textbox and the Log In button.

**Actual result:** After dismissing the tunnel interstitial the login page showed all three controls (plus Show password, Remember me and Forgot Password).

Evidence:
- observation (OBS-001, OBS-002, OBS-003, OBS-004)
- snapshot: `snapshots/mtc-login-001.txt`

## MTC-LOGIN-002 — Blank credentials are rejected with required-field validation

Status: **PASS** · Priority P1 · Type validation · Requirements REQ-LOGIN-002

Preconditions:
- The QA login page is reachable

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Click Log In with both fields empty | The login page stays visible | Clicked Log In with empty fields; URL stayed /login. | PASS |
| 3 | Inspect the form | Visible required-field validation feedback is shown | Visible required-field messages shown under both fields. | PASS |

**Expected result:** The user is not signed in, the login page stays visible and required-field feedback is displayed.

**Actual result:** The page stayed on /login; both fields were marked invalid and messages 'Enter your email or username' and 'Enter your password' appeared.

Evidence:
- observation (OBS-005, OBS-006)
- snapshot: `snapshots/mtc-login-002.txt`

## MTC-LOGIN-003 — Valid QA admin credentials reach the dashboard

Status: **PASS** · Priority P1 · Type positive · Requirements REQ-LOGIN-003

Preconditions:
- The QA login page is reachable
- The admin is signed out

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Admin password (secret-reference: secret QA_ADMIN_PASSWORD)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter QA_ADMIN_EMAIL and QA_ADMIN_PASSWORD and click Log In | The admin dashboard is reached | Submitting the credentials moved the browser to /dashboard. | PASS |
| 3 | Inspect the page | Authenticated navigation is shown and the login form is not shown | Authenticated navigation shown; no login form. | PASS |

**Expected result:** The admin is signed in on the configured dashboard with authenticated navigation and no login form.

**Actual result:** Valid credentials led to /dashboard showing the sidebar navigation; the login form was absent.

Evidence:
- observation (OBS-007, OBS-008, OBS-009, OBS-010, OBS-011, OBS-012, OBS-013, OBS-014)
- snapshot: `snapshots/mtc-login-003.txt`

## MTC-LOGIN-004 — Known admin identifier with an incorrect password is rejected

Status: **PASS** · Priority P1 · Type negative · Requirements REQ-LOGIN-004

Preconditions:
- The QA login page is reachable
- The admin is signed out

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Incorrect password (generated-synthetic)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter QA_ADMIN_EMAIL and a random wrong password and click Log In | The login page stays visible | Submitted; URL stayed /login. | PASS |
| 3 | Inspect the page | Visible authentication failure feedback is shown and no authenticated navigation exists | Alert visible; no sidebar navigation. | PASS |

**Expected result:** The user is not signed in; failure feedback is visible; no authenticated navigation.

**Actual result:** The page stayed on /login with an alert 'invalid email/username or password'; no authenticated navigation.

Evidence:
- observation (OBS-015, OBS-016, OBS-017, OBS-018, OBS-019, OBS-020)
- snapshot: `snapshots/mtc-login-004.txt`

## MTC-LOGIN-005 — Unregistered identifier is rejected

Status: **PASS** · Priority P1 · Type negative · Requirements REQ-LOGIN-005

Preconditions:
- The QA login page is reachable
- The admin is signed out

Test data:
- Unregistered identifier (generated-synthetic)
- Password (generated-synthetic)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter the unregistered identifier and a random password and click Log In | The login page stays visible | Submitted; URL stayed /login. | PASS |
| 3 | Inspect the page | Visible authentication failure feedback is shown and no authenticated navigation exists | Alert visible; no sidebar navigation. | PASS |

**Expected result:** The user is not signed in; failure feedback is visible; no authenticated navigation.

**Actual result:** The page stayed on /login with an alert 'invalid email/username or password'; no authenticated navigation. The wording is identical to the wrong-password case (not specified by requirements).

Evidence:
- observation (OBS-021, OBS-022, OBS-023, OBS-024, OBS-025, OBS-026)
- snapshot: `snapshots/mtc-login-005.txt`

## Traceability

| Requirement | Test case | Manual | Defects | Automation |
|---|---|---|---|---|
| REQ-LOGIN-001 | MTC-LOGIN-001 | PASS | — | PENDING |
| REQ-LOGIN-002 | MTC-LOGIN-002 | PASS | — | PENDING |
| REQ-LOGIN-003 | MTC-LOGIN-003 | PASS | — | PENDING |
| REQ-LOGIN-004 | MTC-LOGIN-004 | PASS | — | PENDING |
| REQ-LOGIN-005 | MTC-LOGIN-005 | PASS | — | PENDING |
