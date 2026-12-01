# Manual test cases and execution results

Issue #5 · run 46633935308 · commit 848f9da · module Customers · environment QA

## Test plan

**Objective:** Validate read-only Customer Roster behaviour (story A-4.5, partial batch) in the QA environment.

**Scope:** Customers module only: roster access, roster fields, name search, ID search, profile. Five scenarios; login is a prerequisite.

**Approach:** Sign in with the approved QA admin account, navigate via the sidebar, verify visible state with accessibility snapshots. Search and profile scenarios require an approved synthetic customer fixture; if none is available they are BLOCKED. No data is created, edited or deleted.

## Summary

| Total | PASS | FAIL | BLOCKED | NOT_EXECUTED |
|---|---|---|---|---|
| 5 | 1 | 0 | 4 | 0 |

## MTC-CUSTOMERS-001 — Customers roster is accessible to an authenticated admin

Status: **PASS** · Priority P1 · Type ui · Requirements REQ-CUSTOMERS-001

Preconditions:
- The QA application is reachable
- The approved QA admin account is available

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Admin password (secret-reference: secret QA_ADMIN_PASSWORD)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the login page and sign in with the approved admin credentials | The dashboard is displayed | Login succeeded and the dashboard URL was reached. | PASS |
| 2 | Click the Customers link in the sidebar | The Customers page opens | Clicking Customers opened /customers. | PASS |
| 3 | Inspect the page | A roster table listing registered customers is displayed | A roster table with customer rows, search, filter and export controls is displayed. | PASS |

**Expected result:** The authenticated admin can open Customers and view the customer roster.

**Actual result:** After signing in, the Customers sidebar link opened /customers, which displays a roster table of registered customers.

Evidence:
- observation (OBS-004, OBS-006, OBS-007, OBS-008, OBS-009)
- snapshot: `snapshots/mtc-customers-001.txt`

## MTC-CUSTOMERS-002 — Roster fields match the documented customer attributes

Status: **BLOCKED** · Priority P1 · Type ui · Requirements REQ-CUSTOMERS-002

Preconditions:
- Signed in as the approved admin
- Customers roster open

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the Customers roster | The roster table is displayed | The roster table was displayed. | PASS |
| 2 | Compare the column headers with name, phone, email, registration date, total rides, total food orders, total courier bookings, aggregate rating | Each applicable attribute is displayed; unavailable ones are recorded explicitly | Four documented attributes (name, phone, email, registration date) are present; the four activity/rating attributes are absent. Release applicability unknown. | BLOCKED |

**Expected result:** All documented attributes applicable to the deployed release are displayed; gaps are recorded.

**Actual result:** Roster shows S.No, User ID, Name & Email, Contact, Joined Date, Last Ride, Actions. Total rides, total food orders, total courier bookings and aggregate rating are not displayed. Whether these are in the deployed release is unconfirmed (page copy mentions rider accounts and ride activity only), so pass/fail cannot be decided. CLARIFICATION REQUIRED.

**Blocked reason:** Deployed release scope for total rides, food orders, courier bookings and aggregate rating is not confirmed; the requirement says to verify only attributes applicable to the confirmed release, so no verdict is possible. Gaps recorded for product owner confirmation.

Evidence:
- observation (OBS-010)
- snapshot: `snapshots/mtc-customers-002.txt`

## MTC-CUSTOMERS-003 — Search by synthetic customer name returns matching record

Status: **BLOCKED** · Priority P1 · Type positive · Requirements REQ-CUSTOMERS-003

Preconditions:
- Signed in as the approved admin
- An approved synthetic customer fixture is available through the trusted test-data mechanism

Test data:
- Synthetic customer name (literal-nonsensitive)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Enter the synthetic customer name in the roster search box | Only matching customer records are listed | Not executed. | BLOCKED |
| 2 | Clear the search box | The full roster is restored | Not executed. | BLOCKED |

**Expected result:** The corresponding matching customer records are returned.

**Actual result:** Not executed: no approved synthetic customer fixture is available through the trusted test-data mechanism; roster entries are not confirmed synthetic and must not be used.

**Blocked reason:** Approved synthetic customer fixture unavailable (no fixture reference provided); the issue requires dependent scenarios to be BLOCKED.

## MTC-CUSTOMERS-004 — Search by synthetic customer ID returns only the matching record

Status: **BLOCKED** · Priority P1 · Type positive · Requirements REQ-CUSTOMERS-004

Preconditions:
- Signed in as the approved admin
- An approved synthetic customer fixture is available

Test data:
- Synthetic customer ID (literal-nonsensitive)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Enter the synthetic customer ID in the roster search box | Only the matching customer is listed, no unrelated records | Not executed. | BLOCKED |

**Expected result:** The corresponding customer record is returned without unrelated records.

**Actual result:** Not executed: no approved synthetic customer ID available.

**Blocked reason:** Approved synthetic customer fixture unavailable; the issue requires dependent scenarios to be BLOCKED.

## MTC-CUSTOMERS-005 — Synthetic customer profile shows correct details and available activity

Status: **BLOCKED** · Priority P1 · Type positive · Requirements REQ-CUSTOMERS-005

Preconditions:
- Signed in as the approved admin
- An approved synthetic customer fixture is available

Test data:
- Synthetic customer (literal-nonsensitive)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the synthetic customer's profile with the View action | The profile shows the correct customer details and documented activity | Not executed. | BLOCKED |
| 2 | Return to the roster | The roster is displayed again | Not executed. | BLOCKED |

**Expected result:** The correct profile and available activity are displayed; coverage gaps are recorded.

**Actual result:** Not executed: opening a profile would expose a customer record that is not confirmed synthetic.

**Blocked reason:** Approved synthetic customer fixture unavailable; actual customer records must not be used.

## Traceability

| Requirement | Test case | Manual | Defects | Automation |
|---|---|---|---|---|
| REQ-CUSTOMERS-001 | MTC-CUSTOMERS-001 | PASS | — | PENDING |
| REQ-CUSTOMERS-002 | MTC-CUSTOMERS-002 | BLOCKED | — | PENDING |
| REQ-CUSTOMERS-003 | MTC-CUSTOMERS-003 | BLOCKED | — | PENDING |
| REQ-CUSTOMERS-004 | MTC-CUSTOMERS-004 | BLOCKED | — | PENDING |
| REQ-CUSTOMERS-005 | MTC-CUSTOMERS-005 | BLOCKED | — | PENDING |
