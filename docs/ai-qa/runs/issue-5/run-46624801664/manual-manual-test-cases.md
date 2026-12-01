# Manual test cases and execution results

Issue #5 · run 46624801664 · commit 848f9da · module Customers · environment QA

## Test plan

**Objective:** Verify the read-only behaviour of the Customers (Users) module in the QA environment.

**Scope:** Five acceptance criteria of the Customers module. Login is a prerequisite and not counted. Filter execution, Export Data, pagination and all write operations are out of scope.

**Approach:** Sign in with the symbolic admin credentials, open Customers via the sidebar, and verify visible state through accessibility snapshots. Only the synthetic QA customer record (identified by its QA-prefixed name and reserved fictional contact number) is used. All actions are read-only.

## Summary

| Total | PASS | FAIL | BLOCKED | NOT_EXECUTED |
|---|---|---|---|---|
| 5 | 5 | 0 | 0 | 0 |

## MTC-CUSTOMERS-001 — Customers sidebar navigation displays the Users page and its controls

Status: **PASS** · Priority P1 · Type navigation · Requirements REQ-CUSTOMERS-001

Preconditions:
- The QA application is reachable
- A valid admin account exists

Test data:
- Admin e-mail (secret-reference: secret QA_ADMIN_EMAIL)
- Admin password (secret-reference: secret QA_ADMIN_PASSWORD)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Open the QA login page and sign in with the admin credentials | The dashboard with the authenticated sidebar is displayed | After passing the tunnel interstitial, signing in with the symbolic credentials reached the dashboard with the authenticated sidebar. | PASS |
| 2 | Click Customers in the sidebar | The Users page opens showing the customer table, a search textbox, a filter button and an Export Data button | Clicking Customers opened the Users page with the table, search textbox, Filter customers button and Export Data button. | PASS |

**Expected result:** The Users page, customer table, search textbox, filter button and Export Data button are displayed.

**Actual result:** After sign-in the sidebar Customers link opened /customers, which showed the Users heading, search textbox, Filter customers button, Export Data button and the customer table.

Evidence:
- observation (OBS-001, OBS-004, OBS-007, OBS-008, OBS-009)
- snapshot: `snapshots/mtc-customers-001.txt`

## MTC-CUSTOMERS-002 — Customer table shows the required columns and View buttons

Status: **PASS** · Priority P1 · Type ui · Requirements REQ-CUSTOMERS-002

Preconditions:
- The admin is signed in and on the Users page

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Inspect the customer table header | Columns S.No, User ID, Name & Email, Contact, Joined Date, Last Ride and Actions are shown | Headers S.No, User ID, Name & Email, Contact, Joined Date, Last Ride and Actions were present. | PASS |
| 2 | Inspect the Actions cell of the listed records | Each available record shows a View button | Each of the six rows had a View button in the Actions cell. | PASS |

**Expected result:** All seven columns are displayed and every listed customer record has a View button.

**Actual result:** The seven required column headers were displayed and all six listed records had a View button.

Evidence:
- observation (OBS-010)
- snapshot: `snapshots/mtc-customers-002.txt`

## MTC-CUSTOMERS-003 — Search by synthetic customer name shows matching records

Status: **PASS** · Priority P1 · Type positive · Requirements REQ-CUSTOMERS-003

Preconditions:
- The admin is signed in and on the Users page
- An approved synthetic QA customer exists

Test data:
- Synthetic customer name (literal-nonsensitive)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Type the synthetic customer name into the search textbox | The table is filtered to the matching customer record(s) | After typing the name and waiting, the table showed one row matching it, with a View button. | PASS |

**Expected result:** The table shows the record matching the synthetic customer name.

**Actual result:** Searching the synthetic customer name reduced the table to the single matching record.

Evidence:
- observation (OBS-011, OBS-012, OBS-013)
- snapshot: `snapshots/mtc-customers-003.txt`

## MTC-CUSTOMERS-004 — Search by synthetic customer User ID shows only that record

Status: **PASS** · Priority P1 · Type positive · Requirements REQ-CUSTOMERS-004

Preconditions:
- The admin is signed in and on the Users page
- An approved synthetic QA customer exists

Test data:
- Synthetic customer User ID (literal-nonsensitive)

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Clear the search textbox | The search box is empty | The search textbox was cleared without error. | PASS |
| 2 | Type the synthetic customer User ID into the search textbox | Only the corresponding customer record is displayed, with no unrelated records | After typing the User ID and waiting, a single row with the matching User ID was displayed. | PASS |

**Expected result:** Exactly the record matching the User ID is displayed.

**Actual result:** Searching the synthetic User ID displayed exactly one record whose User ID matched, with no unrelated records.

Evidence:
- observation (OBS-014, OBS-015, OBS-016, OBS-017)
- snapshot: `snapshots/mtc-customers-004.txt`

## MTC-CUSTOMERS-005 — View opens the selected synthetic customer's details

Status: **PASS** · Priority P1 · Type navigation · Requirements REQ-CUSTOMERS-005

Preconditions:
- The admin is signed in and the synthetic customer row is visible

| # | Action | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Click View on the synthetic customer's row | The customer details view opens | Clicking View opened a customer-specific details page titled User Profile. | PASS |
| 2 | Review the details view | The details correspond to the selected customer (same name and User ID) | The profile card showed the same name and User ID as the selected row, with status, mobile no, joined date, home zone, preferred transaction, e-mail and Ride History sections. | PASS |
| 3 | Click the back control to return to the list | The Users list is displayed again | Clicking Back to Users displayed the Users list again. | PASS |

**Expected result:** The details view displays information for the selected customer.

**Actual result:** View opened a User Profile page for the selected customer showing matching name and User ID and the related profile fields; Back to Users returned to the list.

Evidence:
- observation (OBS-018, OBS-019, OBS-020)
- snapshot: `snapshots/mtc-customers-005.txt`

## Traceability

| Requirement | Test case | Manual | Defects | Automation |
|---|---|---|---|---|
| REQ-CUSTOMERS-001 | MTC-CUSTOMERS-001 | PASS | — | PENDING |
| REQ-CUSTOMERS-002 | MTC-CUSTOMERS-002 | PASS | — | PENDING |
| REQ-CUSTOMERS-003 | MTC-CUSTOMERS-003 | PASS | — | PENDING |
| REQ-CUSTOMERS-004 | MTC-CUSTOMERS-004 | PASS | — | PENDING |
| REQ-CUSTOMERS-005 | MTC-CUSTOMERS-005 | PASS | — | PENDING |
