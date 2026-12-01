# Module testing and the test-data lifecycle

The platform is generic across application modules (Customers, Dashboard, Active Rides, Fleets, Payments, Reports, Settings, ...).
For any registered module it performs functional testing, UI element validation and, **only where the GitHub issue authorises
it**, create / read / update / delete (CRUD) testing, from the requirements in the issue and the documents it references.

## Authentication

The existing Admin login is reused (`QA_ADMIN_EMAIL`, `QA_ADMIN_PASSWORD`). Signing in is a prerequisite for authenticated modules.
There is no per-module, customer or other login, and no new credential per module. Generated code may not touch storage
state, cookies or authorization headers (patch gate), so it cannot introduce one.

## What may be tested: the issue's authorisation

Testing is **read-only by default** (navigation, headings, tables, search, filters, pagination, opening details, UI element and
validation checks). To authorise more, add a line to the issue's *Testing scope*:

```
Authorized operations: read, create, update, delete      (or: Authorized operations: CRUD)
```

Only operations named there are performed. Rules (`ai-qa/lib/authorized-operations.js`):

* Prose never grants anything ("add a filter", "registration date column" are read-only). `delete` is granted only by the word
  `delete` (or `CRUD`) in a directive; create/update never imply it.
* "Read-only" anywhere in the scope wins over a conflicting directive (fail closed).
* The result is stored as `authorizedOperations` in `issue-context.json` (default `["read"]`; a context without it is read-only)
  and shown in the issue comment.

It is enforced in four places: the **manual artifact validator** (a case whose `operation` is not authorised is an error), the
**automation-stage validator** (a patch that adds a create/update/delete method the issue did not authorise is rejected), the
**run-time guard** in `support/testRecords.js` (`AI_QA_DATA_OPERATIONS`, set by the pipeline from the issue context; unset means
read-only), and the agent instructions. A refused operation BLOCKS the scenario; it is never silently skipped or passed.

## UI and functional coverage (manual stage)

The manual testing agent inspects only the elements that apply to the documented requirements and the module: navigation,
headings, buttons, textboxes, dropdowns, checkboxes, radio buttons, tables and column headings, search controls, filters,
pagination, action menus, modals, mandatory-field indicators, validation and success/error messages, empty and loading states,
enabled/disabled controls and cancel/close actions. Each test case may carry:

* `operation`: `read` / `create` / `update` / `delete` (checked against the authorisation);
* `coverage`: `documented` (stated by a requirement or acceptance criterion) or `additional` (extra QA coverage, for example
  element checks no document mentions). A failed *additional* check is not a requirement violation.

Unsupported capabilities are not invented: a module without a create/edit/delete control, or whose documents do not describe
one, gets no such test case. If the application offers suspension or deactivation instead of deletion, that documented operation
is tested.

## The test-data lifecycle

Used by both stages, for any module, with no pre-provisioned data and **no additional GitHub secrets**:

1. **Generate** unique synthetic data: names `AUTOQA-<module>-<time>-<counter>`, e-mails only on `example.test`
   (`testRecords.uniqueName`, `uniqueEmail`; the manual agent uses `AUTOQA-<MODULE>-<runId>-<n>`). Unique even within one
   millisecond; never personal data; passes the sensitive-data scan.
2. **Create** the record through the UI where supported and authorised (`testRecords.beforeCreate()`, then `register`).
3. **Identify** it by its generated name (and optional identifier); nothing is stored outside the run.
4. **Read** it (search for it, open its details, check the details belong to the selected record).
5. **Update** it if authorised (`testRecords.beforeUpdate(module, name)`; `renamed()` after a rename).
6. **Delete / clean up** if authorised (`testRecords.beforeDelete(module, name)`, then `markRemoved`). Whatever is left behind is
   removed by the trusted After hook, which calls `cleanup(currentName)` and `verifyRemoved(currentName)` (the *current* name, so a
   rename cannot leave a record behind).
7. **Verify** cleanup (`verifyRemoved`). 8. **Report** failures: an incomplete or unverified cleanup fails the scenario with
   `TEST_DATA_CLEANUP_FAILED` naming the leftover `AUTOQA-` records so a human can remove them; in manual testing
   `cleanup.status: FAILED` is shown in the issue comment.

### Safety rules

* **Never an existing record.** Only records the scenario itself created (or an explicitly adopted approved fixture) can be updated
  or deleted, and they must carry the `AUTOQA-` marker. Anything else is `TEST_RECORD_NOT_OWNED` (the value is withheld: it may
  be personal). A name that merely contains "QA", or a row that looks like test data, proves nothing.
* **BLOCKED, not bypassed.** A record that cannot safely be created (`testRecords.blocked(reason)`), an operation that is not
  authorised, or an unprovisioned optional fixture BLOCKS the scenario (`FIXTURE_UNAVAILABLE`, run status `BLOCKED`, no PR).
  Application restrictions are never worked around.
* **Static gate** (`ai-qa/lib/patch-gate.js`): a generated page-object/utility method whose name starts with
  create/add/update/edit/modify/rename/delete/remove/destroy/deactivate/suspend/archive/disable must call its guard from
  `support/testRecords.js`. Name non-mutating UI actions apply/select/open/set/toggle. The existing environment, network,
  filesystem and credential rules are unchanged; `support/` cannot be modified by a patch.
* **Read-only data.** Read-only scenarios assert behaviour and structure, not literal customer values, and do not log or attach
  values read from the application. Hard-coded customer information is a review finding.

### Generated-code interface

```js
const testRecords = require('../support/testRecords');
testRecords.uniqueName('customers');                 // AUTOQA-customer-mx4m3nok-a3f
testRecords.beforeCreate();                          // authorised? else TEST_OPERATION_NOT_AUTHORIZED (BLOCKED)
testRecords.register('customers', { name, cleanup: async (current) => { /* UI/API removal */ },
                                    verifyRemoved: async (current) => true /* once it is gone */ });
testRecords.beforeUpdate('customers', name);         // authorised + owned
testRecords.beforeDelete('customers', name);         // explicitly authorised + owned
testRecords.markRemoved('customers', name);          // deleted and verified by the scenario
testRecords.blocked('the create form is not available');   // => BLOCKED
```

Keep test data separate from page objects: pass generated values into page methods as parameters; do not hard-code them in
locators or page code. The optional fixture interface is documented in [SYNTHETIC_TEST_DATA.md](SYNTHETIC_TEST_DATA.md).

## Requirement sources

The issue defines the requirements and the authorised scope; requirement documents (the OneZae User Stories Specification and the
Platform Scope of Work, for example Customers: story A-4.5 and SOW section 5.4) are referenced from the issue and resolved from the
repository (`ai-qa/requirements/`, `docs/`, ...). **Those documents are not in this repository yet** (only the Login proof-of-
concept requirements are), so a Customers issue must either carry its acceptance criteria inline or reference a document you add.
The platform does not invent their content.

## Limitations

* Static checks cannot prove that generated code does not hard-code a real customer name or write its own helper that returns a
  fixed record, nor that a state-changing method really calls its guard on every path; the independent review and human review of
  the draft PR are the controls. Method-name detection can flag an innocently named method (rename it) or miss an oddly named one.
* Cleanup is only as good as the cleanup callback the page object registers. If it cannot remove a record, the failure is reported
  with the record's name and a human must remove it.
* Authorisation is read from free text in the issue. It is a structured directive precisely so ordinary wording cannot grant it,
  but the issue author is trusted to state their intent.
* Nothing here has been exercised against the real QA application or in GitHub Actions (not CI_VERIFIED).
