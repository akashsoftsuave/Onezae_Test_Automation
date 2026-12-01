# Requirement analysis

Issue #5 · run 46624801664 · commit 848f9da · module Customers · environment QA

## REQ-CUSTOMERS-001 — Customers navigation displays the Users page with table, search, filter and Export Data controls (P1)

Navigating to Customers from the authenticated sidebar displays the Users page, customer table, search textbox, filter button and Export Data button.

Source: issue — Acceptance criterion 1

Acceptance criteria:
- **AC-CUSTOMERS-001-1** Navigating to Customers from the authenticated sidebar displays the Users page, customer table, search textbox, filter button and Export Data button.

## REQ-CUSTOMERS-002 — Customer table shows the required columns and a View button per record (P1)

The customer table displays S.No, User ID, Name & Email, Contact, Joined Date, Last Ride and Actions columns. Available customer records display a View button.

Source: issue — Acceptance criterion 2

Acceptance criteria:
- **AC-CUSTOMERS-002-1** The customer table displays S.No, User ID, Name & Email, Contact, Joined Date, Last Ride and Actions columns. Available customer records display a View button.

## REQ-CUSTOMERS-003 — Search by synthetic customer name returns matching records (P1)

Searching using an approved synthetic customer name displays the corresponding matching customer records. The issue does not name the approved record; the assumption is that the QA-prefixed synthetic record is the approved one.

Source: issue — Acceptance criterion 3

Acceptance criteria:
- **AC-CUSTOMERS-003-1** Searching using an approved synthetic customer name displays the corresponding matching customer records.

## REQ-CUSTOMERS-004 — Search by synthetic customer User ID returns only that record (P1)

Searching using an approved synthetic QA customer User ID displays the corresponding customer record without unrelated records.

Source: issue — Acceptance criterion 4

Acceptance criteria:
- **AC-CUSTOMERS-004-1** Searching using an approved synthetic QA customer User ID displays the corresponding customer record without unrelated records.

## REQ-CUSTOMERS-005 — View opens the details of the selected synthetic customer (P1)

Clicking the View button for an approved synthetic QA customer opens the corresponding customer details view and displays information associated with the selected customer.

Source: issue — Acceptance criterion 5

Acceptance criteria:
- **AC-CUSTOMERS-005-1** Clicking the View button for an approved synthetic QA customer opens the corresponding customer details view and displays information associated with the selected customer.

