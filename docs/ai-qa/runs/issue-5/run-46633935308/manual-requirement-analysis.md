# Requirement analysis

Issue #5 · run 46633935308 · commit 848f9da · module Customers · environment QA

## REQ-CUSTOMERS-001 — Authenticated operations user can access the Customers module and view the customer roster (P1)

Story A-4.5 / SOW 5.4: an authenticated operations user can open the Customers module and view the registered customer roster.

Source: issue — REQ-A-4.5-B01-001

Acceptance criteria:
- **AC-CUSTOMERS-001-1** After signing in, the Customers module is reachable through the UI and lists registered customers.

## REQ-CUSTOMERS-002 — Roster displays the documented customer attributes (P1)

The roster displays name, phone, email, registration date, total rides, total food orders, total courier bookings and aggregate rating. Only attributes applicable to the confirmed deployed release are verified; unavailable attributes are recorded explicitly.

Source: issue — REQ-A-4.5-B01-002

> **CLARIFICATION REQUIRED:** The deployed release scope is not confirmed in the issue; product owner / QA lead must confirm whether total food orders, courier bookings, total rides and aggregate rating columns are in the current release.

Acceptance criteria:
- **AC-CUSTOMERS-002-1** Each documented attribute is displayed, or is explicitly recorded as unavailable/out of current release scope with evidence.

## REQ-CUSTOMERS-003 — Search by synthetic customer name returns matching records (P1)

Searching by an approved synthetic customer's name returns the corresponding matching customer records.

Source: issue — REQ-A-4.5-B01-003

Acceptance criteria:
- **AC-CUSTOMERS-003-1** A name search with the approved synthetic customer's name lists the matching customer record(s).

## REQ-CUSTOMERS-004 — Search by synthetic customer ID returns only the matching record (P1)

Searching by an approved synthetic customer ID returns the corresponding customer record without unrelated records.

Source: issue — REQ-A-4.5-B01-004

Acceptance criteria:
- **AC-CUSTOMERS-004-1** An ID search lists the matching customer and no unrelated customers.

## REQ-CUSTOMERS-005 — Customer profile shows correct profile and documented activity information (P1)

Opening an approved synthetic customer record displays the correct profile and available documented activity. Coverage gaps for cross-service activity, payment history, support cases and ratings given are recorded.

Source: issue — REQ-A-4.5-B01-005

> **CLARIFICATION REQUIRED:** Which activity sections exist in the deployed release is not confirmed; product owner must confirm.

Acceptance criteria:
- **AC-CUSTOMERS-005-1** The profile of the approved synthetic customer shows correct details and available activity; gaps are recorded.

