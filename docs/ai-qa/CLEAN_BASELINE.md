# Clean POC baseline (`poc/ai-qa-clean-framework`)

Purpose: prove that the AI QA workflow can generate application automation **from scratch** from a GitHub issue.
On this branch `features/`, `pages/` and `step_definitions/` hold only `.gitkeep`. Everything else (framework, platform,
workflows, Admin authentication and the authorised-CRUD test-data lifecycle) is the normal, complete platform.

## What an empty baseline means

| Area | Behaviour |
|---|---|
| `npm run test:dry-run` | succeeds with `0 scenarios` (the framework loads no application file). |
| `npm test` | **fails** with `NO_SCENARIOS_EXECUTED` when no scenario executed a step (empty baseline, a tag that matches nothing, scenarios that only skipped). No HTML report is rendered for such a run. |
| Module registry | `ai-qa/config/modules.json` is unchanged. Every module reports `moduleAutomation.status = NEW` with every registered file listed as missing; the issue is still `ACCEPTED`. |
| Automation validation | a `COVERED`/`PARTIAL` mapping to a feature file that does not exist is rejected; `NEW` coverage must create the registered files. |
| Scoped execution | zero scenarios, a missing report, scenarios without an executed step, or declared files missing from the checkout are `ERROR`, never `PASSED`. |
| Page objects | `support/hooks.js` no longer creates any page. Steps call `this.pageObject(PageClass)` (scenario-scoped, created on demand). |
| `onezae-playwright.yml` | a *Detect the application automation baseline* step runs after the dry run. With no `.feature` file the availability check and `npm test` are skipped, the job summary, the sanitised report and the deploy log say **NOT_EXECUTED** (a `::warning` annotation too), and the report page is a placeholder. A feature file that exists but executes nothing still fails. |

## Generated patches and draft PRs

* New (untracked) feature, page-object and step files are staged by `collectPatch` and appear as `new file` entries in `final.patch`.
* A draft PR needs a **meaningful** change: at least one feature file, or one `pages/`, `step_definitions/` or `utils/` JavaScript file, with an added
  line that is not blank or a comment. `.gitkeep`, documents and comment-only files never create a PR (`NO_MEANINGFUL_AUTOMATION_CHANGE`).
  The decision (`publish-decision.js`) and the publisher (`publish.js`) both check this independently.
* The pull-request **base is the branch the run checked out**: `BASE_BRANCH` is `github.ref_name`, and `publish.js` refuses a base that differs from
  `GITHUB_REF_NAME`, a run on a tag, a malformed branch name, or a checkout whose `HEAD` is not `GITHUB_SHA`. The generated branch
  `ai-qa/issue-<n>-<run>` is created from that commit and the draft PR targets that branch.

## Running it on the POC branch

```text
gh workflow run ai-qa-workflow.yml --ref poc/ai-qa-clean-framework -f issue_number=<N>
```

* `workflow_dispatch` runs the workflow file **of the ref you choose**, so the POC branch is a supported dispatch target. This is GitHub behaviour that cannot
  be exercised locally: confirm it with the first real dispatch (GitHub lists a workflow for manual dispatch only when a copy exists on the default branch).
* `issues` events (opened / labelled `ai-qa`) always run the **default-branch** copy: they check out `main` and would target `main`. Use
  `workflow_dispatch` for POC runs. This cannot be changed from inside the POC branch.
* No new secret is needed: ordinary testing uses `QA_ADMIN_EMAIL`, `QA_ADMIN_PASSWORD` and `QA_BASE_URL`. The synthetic fixtures and phone numbers stay optional.

## Platform tests without application automation

`ai-qa/tests/fixtures/temp-project.js` builds hermetic temporary projects: `makeTempProject({ baseline: false })` is the empty baseline;
the default adds a small synthetic login automation from `ai-qa/tests/fixtures/app-baseline/` (test-only, never copied into the repository's
`features/`, `pages/` or `step_definitions/`). `ai-qa/tests/clean-baseline.test.js` pins the behaviour above.
