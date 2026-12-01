# Manual test cases and execution results

Issue #3 · run 46610891224 · commit c0b0c34 · module Login · environment QA

## Test plan

**Objective:** Verify the admin login behaviour in the QA environment.

**Scope:** Five Login scenarios from the issue; no data created, edited or deleted.

**Approach:** Execute each scenario in a real browser from a fresh navigation to the login page; verify visible state through accessibility snapshots.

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
| 1 | Open the login page | The login page is displayed | Login page displayed after the tunnel interstitial was dismissed. | PASS |
| 2 | Inspect the form | Email/Username* textbox, Password* textbox and Log In button are visible | Email/Username* textbox, Password* textbox and Log In button present. | PASS |

**Expected result:** The login page shows an Email/Username* textbox, a Password* textbox and a Log In button.

**Actual result:** After dismissing the tunnel interstitial, all three controls were visible.

Evidence:
- observation (OBS-001, OBS-002, OBS-003, OBS-004)
- snapshot: `snapshots/mtc-login-001.txt`

## MTC-LOGIN-002 — Blank credentials are rejected with required-field validation

Status: **PASS** · Priority P1 · Type validation · Requirements REQ-LOGIN-002

Preconditions:
- The QA login page is reachable

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page with empty fields | The login page is displayed | Login page displayed with empty fields. | PASS |
| 2 | Click Log In without entering anything | The login page stays visible and required-field validation feedback is shown | Inline messages appeared under both fields; still on /login. | PASS |

**Expected result:** The user is not signed in, the login page remains and visible required-field validation feedback appears.

**Actual result:** Login page remained; both fields were marked invalid with inline required-field messages.

Evidence:
- observation (OBS-005, OBS-006)
- snapshot: `snapshots/mtc-login-002.txt`

## MTC-LOGIN-003 — Valid QA admin credentials reach the dashboard

Status: **PASS** · Priority P0 · Type positive · Requirements REQ-LOGIN-003

Preconditions:
- The QA login page is reachable

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Admin password (secret-reference: secret QA_ADMIN_PASSWORD)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter the admin e-mail and password and click Log In | The configured admin dashboard opens with authenticated navigation and no login form | After submitting the admin credentials the dashboard opened with authenticated navigation and no login form. | PASS |

**Expected result:** The browser reaches the admin dashboard, authenticated navigation is shown and the login form is gone.

**Actual result:** Browser moved to the /dashboard path; sidebar navigation shown and no login form.

Evidence:
- observation (OBS-019, OBS-020, OBS-021, OBS-022, OBS-023, OBS-024)
- snapshot: `snapshots/mtc-login-003.txt`

## MTC-LOGIN-004 — Known admin identifier with an incorrect password is rejected

Status: **PASS** · Priority P1 · Type negative · Requirements REQ-LOGIN-004

Preconditions:
- The QA login page is reachable

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Incorrect password (generated-synthetic)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter the admin e-mail and a wrong password, click Log In | Login page remains, authentication failure feedback is visible, no authenticated navigation | Alert shown, still on /login, no authenticated navigation. | PASS |

**Expected result:** The user is not signed in and visible authentication failure feedback is shown.

**Actual result:** Login page remained with an alert 'invalid email/username or password'; no authenticated navigation.

Evidence:
- observation (OBS-007, OBS-008, OBS-009, OBS-010, OBS-011, OBS-012)
- snapshot: `snapshots/mtc-login-004.txt`

## MTC-LOGIN-005 — Unregistered identifier is rejected

Status: **PASS** · Priority P1 · Type negative · Requirements REQ-LOGIN-005

Preconditions:
- The QA login page is reachable

Test data:
- Unregistered identifier (generated-synthetic)
- Password (generated-synthetic)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page | The login page is displayed | Login page displayed. | PASS |
| 2 | Enter the unregistered identifier and a password, click Log In | Login page remains, authentication failure feedback is visible, no authenticated navigation | Alert shown, still on /login, no authenticated navigation. | PASS |

**Expected result:** The user is not signed in and visible authentication failure feedback is shown.

**Actual result:** Login page remained with an alert 'invalid email/username or password'; no authenticated navigation.

Evidence:
- observation (OBS-013, OBS-014, OBS-015, OBS-016, OBS-017, OBS-018)
- snapshot: `snapshots/mtc-login-005.txt`

## Traceability

| Requirement | Test case | Manual | Defects | Automation |
|---|---|---|---|---|
| REQ-LOGIN-001 | MTC-LOGIN-001 | PASS | — | PENDING |
| REQ-LOGIN-002 | MTC-LOGIN-002 | PASS | — | PENDING |
| REQ-LOGIN-003 | MTC-LOGIN-003 | PASS | — | PENDING |
| REQ-LOGIN-004 | MTC-LOGIN-004 | PASS | — | PENDING |
| REQ-LOGIN-005 | MTC-LOGIN-005 | PASS | — | PENDING |
