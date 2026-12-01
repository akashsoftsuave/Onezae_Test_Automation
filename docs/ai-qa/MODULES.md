# AI QA — modules, issue form and validation verdicts

The platform is **generic**: any module of the OneZae Admin Panel can be tested from an issue, provided the module is
**registered**. Nothing in the workflow, prompts or schemas is specific to Login.

## 1. How a module is registered (the only security-relevant switch)

`ai-qa/config/modules.json` is the allow-list. A module is accepted only when it has an entry with `"enabled": true`.
An issue can never register or enable a module: the issue is untrusted data and only the committed file counts.

| Field | Meaning |
|---|---|
| `enabled` | `true` accepts issues for the module; `false` is the kill-switch (verdict `UNSUPPORTED_MODULE`, "registered but disabled") |
| `displayName`, `aliases` | Names accepted in the issue (case/space-insensitive): `Active Rides` = `ActiveRides` |
| `featureFiles` | The **only** feature files the automation agent may map coverage to, create, or execute for this module |
| `pageObjects`, `stepDefinitions` | Where the module's page objects / steps live (or must be created) |
| `moduleTags`, `scenarioTagPattern` | Tag convention for new scenarios, e.g. `@CUST-001` (not enforced by code; given to the agent) |
| `pocMaxScenarios` | Upper bound on manual test cases for the module (cost and scope control). Raise it in a reviewed PR if a module needs more |

`ai-qa/lib/issue.js` → `validateRegistry()` rejects a malformed registry (paths outside `features/`, `pages/`,
`step_definitions/`, invalid regex, alias collisions, ...) with `BLOCKED_CONFIGURATION` instead of running with a half-defined scope.

Controls that are **not** module-specific and stay in force for every module: actor authorisation, `QA` as the only environment,
the host allow-list (`QA_BASE_URL` / `AI_QA_ALLOWED_HOST_PATTERNS`), the browser origin guard and closed tool vocabulary,
no screenshots after authentication, secret redaction, artifact validation, the patch gate (only `features/ pages/ step_definitions/ utils/`,
no deletions) and the draft-PR-only publishing job.

### Onboarding a new module (e.g. "Vendors")

1. Add an entry to `ai-qa/config/modules.json` (copy `Customers`): keys without spaces (`Vendors`), `featureFiles: ["features/Vendors.feature"]`,
   `pageObjects: ["pages/VendorsPage.js"]`, `stepDefinitions: ["step_definitions/Vendors.steps.js"]`, a unique tag prefix.
2. Add the display name to the `Target module` options of `.github/ISSUE_TEMPLATE/ai-qa-task.yml` (the test
   `template: the issue form offers every registered module` fails if the two drift apart).
3. Run `npm run ai-qa:test` (registry validation + issue tests) and open a pull request. **Registration is reviewed like code**
   (add `ai-qa/config/` and `.github/` to CODEOWNERS if you want mandatory owner review).
4. After the PR is merged into the default branch, create the issue. No existing automation is needed: the automation agent
   creates the feature file, page object and step definitions listed in the registry (`moduleAutomation.status: NEW`).

## 2. Writing the issue

Use the **AI QA task** form. Requirements may be **inline**, **referenced**, or both:

| Section | Required | Notes |
|---|---|---|
| Target module | yes | any registered module |
| Feature description | yes | |
| Acceptance criteria | yes | inline, one testable criterion per line |
| Requirement document references | no | repository paths under `docs/`, `requirements/`, `ai-qa/requirements/`, `features/`, `pages/`, `step_definitions/`, or links to this repository's issues/files. They must exist on the default branch |
| Application flows | no | **inline** user journeys (numbered steps) |
| Application flow references | no | same rules as requirement references; this field takes paths/links only, not flow text |
| Environment | yes | `QA` only |
| Testing scope | yes | in / out of scope |
| Expected deliverables | yes | |

Unrecognised `###` headings are ignored and listed as a warning; text that is not a reference is rejected (not silently dropped).
If you hand-write the issue instead of using the form, keep the exact `### Heading` names.

## 3. Validation verdicts

Job 1 ("Validate issue") stays green when it *ran*; it states the outcome in the log, the **job summary**, a run **annotation**,
the `ai-qa-issue-validation` artifact and (when a comment is allowed) the issue comment. Only `ACCEPTED` means testing started.

| Verdict | Meaning | Reported where | Action |
|---|---|---|---|
| `ACCEPTED` | Issue accepted; jobs 2-10 run | log, summary, artifact, comment | none |
| `UNSUPPORTED_MODULE` | module not registered, or registered but `enabled:false` | log, summary, annotation (error), artifact, comment | register/enable in `modules.json` (PR), then re-run |
| `INVALID_REQUIREMENTS` | form fields missing/empty/too long, or a reference path that is not allowed | same | fix the issue, re-run |
| `MISSING_REQUIREMENT_DOCUMENT` | a referenced repository/issue document cannot be read | same | commit the document or inline the requirements, re-run |
| `BLOCKED_CONFIGURATION` | environment other than `QA`, broken registry, issue not open / not labelled, parser produced nothing | same | see the reason; `TROUBLESHOOTING.md` |
| `DUPLICATE` | another run for the same issue was started (`opened` + `labeled` fire together) | log, summary, annotation (warning), artifact. **No comment** | none; use `workflow_dispatch` for an intentional re-run |
| `UNAUTHORIZED` | actor lacks write access / not in `AI_QA_ALLOWED_USERS` | log, summary, annotation, artifact. **No comment** (by design: no bot output for unauthorised users) | ask a maintainer to run it |

## 4. Re-running

* **Edit the issue, then** run *Actions → AI QA Workflow → Run workflow* with the issue number (`workflow_dispatch`): never deduplicated, no label needed.
* Or remove and re-add the `ai-qa` label after more than 10 minutes (a re-label inside the window is treated as the double trigger of one creation).
* **"Re-run all jobs" / "Re-run failed jobs" re-use the original commit.** The run checks out the same SHA, so it keeps the
  `modules.json` and workflow that existed when it first ran: registering a module (or fixing the workflow) and then clicking
  *Re-run* gives the same verdict again. Start a **new** run (`workflow_dispatch` or re-label) after the fix is on the default branch.
  The issue text itself is fetched live at run time, so an edited issue is re-read.
