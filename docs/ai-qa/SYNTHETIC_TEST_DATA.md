# Approved synthetic fixtures (optional)

> **These fixtures are optional.** Ordinary module testing (Customers and every other module) needs no pre-provisioned data and
> **no additional GitHub secrets**: scenarios that change data generate their own unique synthetic records and clean them up
> (see [TEST_DATA_LIFECYCLE.md](TEST_DATA_LIFECYCLE.md)); read-only scenarios assert behaviour and structure. Use a fixture only
> for a scenario that genuinely needs a record that already exists in the QA application and cannot be created by the run.

This page explains how generated automation obtains such a pre-provisioned record **without** reading the environment, what
happens when it is not provisioned, and the optional GitHub secrets that provision it.

## Why this exists (Customers issue #5, run 46624801664)

The generated `CustomersPage.js` read environment-based test data (`QA_SYNTHETIC_CUSTOMER_NAME`). The patch validator
rejected it: *added code reads the environment wholesale (`process.env` or `process.env[...]`)*. The validator is working as
designed and was **not** relaxed. Generated code runs in a job that holds QA credentials, so it may not read `process.env`
generally, a variable outside a short allow-list, or any variable named `QA_SYNTHETIC_*` directly.
(The original rejected source was not available when this was written. The reported rule is the wholesale one, so the code
most likely used a dynamic `process.env[name]`; a direct `process.env.QA_SYNTHETIC_CUSTOMER_NAME` would have been reported
as a non-approved variable instead.)

## The approved interface

`support/syntheticData.js` is **trusted code**. It sits under `support/`, which no automation patch may touch
(`ai-qa/lib/patch-tools.js` refuses it by an explicit protected-path list, independent of the writable-path configuration).

```js
const syntheticData = require('../support/syntheticData');

syntheticData.get('customers', 'name');                 // 'the approved synthetic customer name'
syntheticData.require('customers', ['name', 'id']);     // { name, id }
syntheticData.has('customers', 'id');                   // true / false
```

| Module | Field | Variable (optional GitHub **secret**) | Only for scenarios that tag it |
|---|---|---|---|
| `customers` | `name` | `QA_SYNTHETIC_CUSTOMER_NAME` | a scenario that needs a pre-existing customer by name |
| `customers` | `id` | `QA_SYNTHETIC_CUSTOMER_ID` | a scenario that needs a pre-existing customer by ID |

Only these (module, field) pairs exist. Each maps to exactly one fixed variable name; nothing is derived from the caller's
input. An unknown module or field, a prototype key (`__proto__`, `constructor`), or a credential name is rejected as
*not an approved fixture*. There is no function that lists values, searches, falls back or supplies a default.

### Declaring that a scenario needs a fixture

Tag it `@synthetic-<module>-<field>`, one tag per field:

```gherkin
  @CUST-002 @synthetic-customers-name
  Scenario: Search customers by name
  @CUST-003 @synthetic-customers-id
  Scenario: Search customers by ID
  @CUST-004 @synthetic-customers-name @synthetic-customers-id
  Scenario: View customer details
```

The Customers navigation and table-validation scenarios need no fixture and carry no such tag, so they run whether or not the
secrets exist. A malformed or unapproved tag (`@synthetic-orders-id`, `@synthetic-customers`) blocks the scenario too.

## What happens when a fixture is not provisioned

1. The first `Before` hook (`support/hooks.js`) calls `assertScenarioFixtures`, **before any browser or context exists**. A
   missing, blank, control-character or over-200-character value throws `SYNTHETIC_FIXTURE_UNAVAILABLE: customers.name
   (QA_SYNTHETIC_CUSTOMER_NAME: not provisioned)`. Variable *names* appear in messages, never values.
2. The classifier maps that to `FIXTURE_UNAVAILABLE` (confidence high). It is **not** an application defect, **not** an
   automation defect, and **never** triggers a correction session.
3. The scenario is reported **BLOCKED**: `totals.blocked`, a row in the failure table, and `finalStatus: BLOCKED` when every
   outstanding scenario is blocked (`FAILED` if any real failure exists, `ERROR` if a scenario proved nothing). The stage
   shows ⛔ BLOCKED in the issue comment. Scenarios are never passed, skipped silently or run against other data.
4. A BLOCKED run is not `PASSED`, so **no draft pull request** is created (`EXECUTION_BLOCKED` in the publishing decision).
5. Before the run starts, `run-scoped-tests.js` prints and records a *Fixture preflight* note for each selected scenario that
   will be blocked. It lists names and reasons only.

Nothing ever substitutes a real customer. A customer is not treated as synthetic because its name contains "QA", and nothing
picks "the first row". The only source is the explicitly provisioned variable.

## Optional GitHub configuration

Only if you want fixture-based scenarios to run instead of being BLOCKED, create these as **repository or `ai-qa` environment secrets** (Settings → Secrets and variables → Actions). Use secrets, not
variables: variables are not masked in logs and the workflow test rejects `vars.QA_SYNTHETIC_*`.

| Secret | Needed by | Value |
|---|---|---|
| `QA_SYNTHETIC_CUSTOMER_NAME` | only scenarios tagged `@synthetic-customers-name` | the exact name of a customer record created for automation in the QA application |
| `QA_SYNTHETIC_CUSTOMER_ID` | only scenarios tagged `@synthetic-customers-id` | that record's customer ID |

Nothing else depends on them. With neither secret set, navigation, table, search, create/update/delete (when authorised) and
every other ordinary scenario run normally; only fixture-tagged scenarios are BLOCKED.

They are exposed only to the *Run the scoped scenarios* and *Sanitise before upload* steps of job 8
(`automation-execution`). No agent job, no Claude process and no other job receives them. A fixture record must be created and
owned by the QA team and must not be a real customer. Provisioning it in the application is a manual QA task; this repository
does not create it.

## Security controls

| Control | Where | Test |
|---|---|---|
| Generated code cannot read `process.env`, an unapproved variable, or name a `QA_SYNTHETIC_*` variable | `lib/patch-gate.js` (unchanged rules + one added rule) | `synthetic-data.test.js` |
| The trusted interface cannot be modified by a patch (also not via case variants, `./`, `..`, rename, delete, or a widened writable list) | `lib/patch-tools.js` `isProtectedPath` | same |
| Registry names must match `QA_SYNTHETIC_*` and may not look like credentials; checked when the module loads | `support/syntheticData.js` | same |
| Values are treated as secrets: redacted from Cucumber logs, failure messages, the execution summary, copied reports and the comment | `lib/run-context.js` `SECRET_NAMES`, `lib/classify.js`, `scripts/sanitize-dir.js` | same |
| Cucumber gets the variables but no token; the Claude correction process gets neither | `lib/scoped-run.js` `buildTestEnv`, `lib/claude-runner.js` `buildChildEnv` | same |
| Secrets only on the two job-8 steps, from `secrets.*` | workflow | same |

## Adding a module's fixtures

Add one entry to `APPROVED` in `support/syntheticData.js` (`modulekey: { field: 'QA_SYNTHETIC_<MODULE>_<FIELD>' }`), add the
GitHub secret, and tag scenarios `@synthetic-modulekey-field`. Tags, blocking, redaction, preflight and the protected-path
check need no other change. This is a reviewed code change: agents cannot make it.

## Limitations

* Values shorter than 4 characters are not redacted (the pipeline-wide minimum); use a longer synthetic ID.
* Static checks cannot prove that generated code does not hard-code a real customer name as a string literal, or create its
  own helper that returns a fixed record. The independent review agent and human review of the draft PR are the controls for
  that; the interface only guarantees that *approved* data cannot be obtained any other way.
* The fixture's *existence in the application* is not verified, only that it is provisioned. A stale or deleted record makes
  the scenario fail as a normal assertion failure.
* The manual-testing agent does not receive these values, so manual search scenarios against the fixture are out of scope here.
* None of this has been exercised in GitHub Actions (not CI_VERIFIED); it is verified locally with the real Cucumber runner.
