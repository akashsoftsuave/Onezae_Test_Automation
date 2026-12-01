# AI QA platform — troubleshooting

Start with the **sticky comment** on the issue (blockers are listed there) and the run's **Summary → Artifacts**
(`ai-qa-preflight-*`, `ai-qa-manual-raw`, `ai-qa-manual-validated`, `ai-qa-automation`, `ai-qa-execution`, `ai-qa-review`).

| Symptom | Likely cause | Fix |
|---|---|---|
| Workflow never starts on a new issue | workflow not on the default branch; issue lacks the `ai-qa` label; label does not exist | merge the workflow to `main`; create the label; add it to the issue |
| Run starts but stops after job 1 | `authorization: DENIED` (no write access / not in `AI_QA_ALLOWED_USERS`) — **no comment is posted for unauthorised users by design** | use a user with write access, or have a maintainer add the label |
| Job 1 is **green** but jobs 2-9 are all *skipped* and only "Publish results" ran | the issue was **not accepted**: job 1 ran, its verdict is not `ACCEPTED`. Read the job summary / the `::error::` annotation / the `ai-qa-issue-validation` artifact / the top of the issue comment: `UNSUPPORTED_MODULE`, `INVALID_REQUIREMENTS`, `MISSING_REQUIREMENT_DOCUMENT`, `BLOCKED_CONFIGURATION` (see `MODULES.md` §3) | fix what the verdict says, merge it, then start a **new** run (`workflow_dispatch`) |
| Fixed the cause, clicked **Re-run**, same verdict | a re-run reuses the original commit, so it still has the old `modules.json` / workflow | start a new run: `gh workflow run ai-qa-workflow.yml -f issue_number=N` |
| Comment says `Issue form: …` / `Issue validation: …` | a required form field is empty, module not registered or disabled, environment not `QA`, field too long, a referenced document is missing | edit the issue and re-label, or `gh workflow run … -f issue_number=N` |
| `QA URL policy: AI_QA_ALLOWED_HOST_PATTERNS is not configured` | allow-list variable missing (fails closed) | set `AI_QA_ALLOWED_HOST_PATTERNS` (e.g. `*.devtunnels.ms`) |
| `DNS resolution … ENOTFOUND` | tunnel expired / wrong URL | start the tunnel; update `QA_BASE_URL` |
| `Network exposure … private/loopback` | URL resolves to a private address | public QA URL, or self-hosted runner + `AI_QA_ALLOW_PRIVATE_NETWORK=true` |
| `HTTP 502/530` from `/login` | tunnel up but app down | start the app |
| `Tunnel warning page` WARN | Dev Tunnels / ngrok interstitial | expected; the browser step dismisses it. If dismissal fails, check the page still shows a Continue / Visit Site button |
| Claude job `PENDING_CONFIGURATION` | `ANTHROPIC_API_KEY` (or the chosen method's secret) missing; secret stored in an environment other than `ai-qa` | add the secret; re-run |
| `Claude invocation failed: FAILED … API Error` | invalid key, no network egress to `api.anthropic.com`, budget/rate limit | check the key and the job log excerpt in `ai-qa-preflight-claude` |
| `CLAUDE.md discovery` FAIL | `CLAUDE.md` not committed / checkout is not the default branch | commit `CLAUDE.md` (and `.github/instruction.md`, the skill) |
| `Project instruction/skill discovery` FAIL or `ENOENT … SKILL.md` | `.github/skills/strict-automation-review/` is git-ignored or uncommitted | the updated `.gitignore` re-includes it; `git add` it |
| `playwright-mcp: … FAIL`, adapter PASS | Chrome missing/sandbox issue on the runner | the adapter is used automatically; for MCP set `AI_QA_BROWSER_NO_SANDBOX=true` or fix Chrome |
| `Neither browser mode could load the QA login page` | login page unreachable from the runner, or markup changed (`Email/Username*`, `Password*`, `Log In`) | open the URL from a clean browser; update the identity check in `lib/browser-probe.js` if the UI intentionally changed |
| `Claude could not invoke the browser tools` | Claude CLI/MCP incompatibility, tool allow-list mismatch | read `ai-qa-preflight-browser/claude-browser.json`; confirm the pinned CLI version; try `controlled-adapter` |
| Manual artifacts `INVALID` | see the listed errors: missing audit entry, PASS without evidence, secret detected, scope exceeded … | the raw artifacts are kept in `ai-qa-manual-raw`; fix prompts/skills; re-run. The comment deliberately withholds invalid content |
| `Browser action budget exhausted` | scenarios need more actions | raise `AI_QA_MAX_BROWSER_ACTIONS`; do not exceed what the scope needs |
| `Claude reported error_max_turns / error_max_budget_usd` | stage limits in `ai-qa/config/limits.json` too low | raise deliberately; review cost |
| `Patch verification failed` / `Changes outside the writable areas` | agent touched a protected path, deleted a file, or added a binary | by design nothing is exported; inspect `ai-qa-automation/stage-run.json` |
| Execution `FAILED` with `APPLICATION_DEFECT` | the app violates the requirement (manual FAIL corroborates) | not an automation problem: fix the application; assertions are intentionally never weakened |
| Execution `FAILED` with `AUTHENTICATION_ISSUE` | credentials/`ADMIN_LANDING_PATH` wrong for automation | check `QA_ADMIN_*` and `ADMIN_LANDING_PATH` |
| `TEST_DATA_ISSUE … must be configured` | a variable the existing framework needs is unset | set it as a variable/secret (same names as the existing CI) |
| Scenarios show **BLOCKED** / `FIXTURE_UNAVAILABLE` / `SYNTHETIC_FIXTURE_UNAVAILABLE: customers.name (...)` | only fixture-tagged scenarios need `QA_SYNTHETIC_*` secrets, and they are **optional** | either set the secrets (`SYNTHETIC_TEST_DATA.md`) or let the scenario create its own record (`TEST_DATA_LIFECYCLE.md`); no PR is created until the run passes |
| `TEST_OPERATION_NOT_AUTHORIZED: create/update/delete is not authorised` / manual error `operation ... is not authorised` | the issue's testing scope does not authorise the operation (testing is read-only by default) | add `Authorized operations: read, create, update, delete` (or `CRUD`) to the issue's *Testing scope* if the operation is intended, then start a new run |
| `TEST_RECORD_NOT_OWNED` | automation tried to modify/delete a record it did not create | by design; the scenario must create its own `AUTOQA-` record first (`TEST_DATA_LIFECYCLE.md`) |
| `TEST_DATA_CLEANUP_FAILED` / manual `cleanup FAILED` | a synthetic `AUTOQA-` record could not be removed or verified gone | the message names it: delete it in the QA application, then fix the cleanup callback |
| Patch rejected: `added create/update/delete method ... without the owned-record guard` | a state-changing page method does not call `testRecords.before*` | call the guard, or rename a non-mutating helper (apply/select/open/set/toggle) |
| Patch rejected: `reads the environment wholesale` / `names a synthetic test-data variable directly` | generated code read `process.env` for test data | by design; the page object must use `require('../support/syntheticData')` (see `SYNTHETIC_TEST_DATA.md`); never relax the validator |
| A pull request contains only `docs/ai-qa/runs/issue-N/run-ID/*` reports (issue 3 → PR #6, issue 5 → PR #7/#8) | the run executed a platform version **before** the publishing corrections (commit 848f9da and earlier): it committed reports and opened a PR whenever any report existed, even with an empty patch, `PASSED` with 0 scenarios or a `BLOCKED` review | deploy the corrected platform (see `IMPLEMENTATION_STATUS.md`, "Deployment"); the corrected publisher commits only a verified automation patch and otherwise posts the comment only. Close the report-only PR manually |
| Publish: `Publishing: branch/PR creation failed` | "Allow GitHub Actions to create pull requests" is off, or branch protection blocks the push | enable the setting; the comment is still posted |
| No draft PR although tests ran | **by design** when existing automation already covers the requirements (`COMMENT_ONLY` / `NOT_REQUIRED`), or when any quality gate failed or did not run | read "Publishing decision" and its gate table in the issue comment, or `ai-qa-publishing-decision` in the run artifacts |
| Local test failures (`npm run ai-qa:test`) about a browser | Chromium for Playwright not installed | `npx playwright install chromium` (set `AI_QA_BROWSER_CHANNEL=chrome` to use installed Chrome) |
| Local `claude` not found on Windows | npm `.cmd` shim | the runner resolves `claude.exe` from `PATH`; or set `AI_QA_CLAUDE_BIN` |

## Manual artifacts `INVALID`: "required redaction before upload"

Seen in run 46594267005: job 6 failed with `requirements.json`, `manual-test-cases.json` and `manual-execution-results.json: required redaction before upload (the agent wrote sensitive content)`.

**What it means.** The quarantine step (`sanitize-dir.js`, runs before every upload) rewrote those files in place because a sanitizer rule matched the text the agent wrote. The validator then reports every rewritten file as a leak, because a file that needed redaction means the agent put sensitive-looking content into an artifact. The content scan inside job 6 runs *after* the redaction, so it finds nothing left, and only the quarantine record remains.

**Which rule, which field.** New runs record this (never the value) in the error and in `sanitization-report.json`:
`requirements.json: required redaction before upload (…: email at $.requirements[0].description)`. For a run from before this was recorded, or to inspect one offline:

```
gh run download <run-id> -n ai-qa-manual-raw -D ai-qa-out/diagnose        # ai-qa-out/ is git-ignored
node ai-qa/scripts/diagnose-redaction.js --dir ai-qa-out/diagnose
```

The original values are not recoverable from a sanitised artifact, and the tool never tries. For the old format the rule and field are reconstructed from the `[REDACTED_*]` markers; an `email` or `phone` marker is reported as `UNKNOWN` because only a person can say whether the redacted text was real data or realistic-looking test data. `configured-secret`, token and header markers are always genuine.

**How it is prevented now.** The manual stage runs a local quality gate *before* upload (see SECURITY.md): it scans with the real secret values, and for e-mail/phone text in JSON artifacts it starts at most `maxArtifactCorrectionAttempts` (2) correction sessions that receive only file, JSON path and category. A leaked credential is never corrected: the stage is `INVALID` and downstream agents do not run.

## Status words

| Status | Meaning |
|---|---|
| `PASSED` | the stage ran and its checks succeeded |
| `FAILED` | the stage ran and failed (tooling or runtime error) |
| `BLOCKED` | not run, because an earlier stage did not succeed |
| `PENDING_CONFIGURATION` | a required secret/setting is missing: **nothing was verified** (the Claude job stays green on purpose, so read its job summary or the annotation) |
| `NOT_EXECUTED` | intentionally not run (for example `stop_after`) |
| `INVALID` | the stage ran but its output failed validation and was not used |

## Recovery

* Re-run only what you need with `workflow_dispatch` (`stop_after`: `preflight`, `manual`, `automation`, `full`). A re-run starts from the
  beginning of the selected span; artifacts of earlier runs remain downloadable until retention expires.
* A failed later stage never deletes earlier artifacts: each stage uploads with `if: always()`.
* To stop a runaway run: cancel it in the Actions UI (jobs are cancel-safe; the per-issue concurrency group then releases).

## `sh: 1: playwright: not found` in the existing pipeline

Cause (reproduced with npm 10.9.2, the npm bundled with Node 22): the AI QA tooling `@playwright/mcp` depends on an **alpha** Playwright. When that copy was hoisted to the root as a *dev-only* package it claimed the `playwright` bin name; `npm ci --omit=dev` then omitted it **and did not link `@playwright/test`'s own CLI**, so `npx playwright` found nothing (exit 127). A full `npm ci` hid the problem.

Fix: `package.json` → `overrides` pins MCP's `playwright`/`playwright-core` to the exact version `@playwright/test` uses, so the whole tree has **one** Playwright, hoisted as a production package. The existing workflow also runs `npx --no-install playwright --version` before `npx --no-install playwright install --with-deps chromium`, so the browser revision always matches the tests and a missing CLI fails loudly instead of downloading a different Playwright.

When you upgrade `@playwright/test`, change the two override versions to the same number (`ai-qa/tests/ci-workflow.test.js` fails otherwise). To check a clean install the way CI does it: `npx -y npm@10 ci --omit=dev && npx --no-install playwright --version`.

## GitHub Pages job skipped

The deploy job runs only when the workflow ref is the default branch (`github.ref == refs/heads/<default_branch>`), the run was not cancelled and the test job was not skipped. A run started with *Run workflow* on any other branch therefore never deploys; the run summary now states `GitHub Pages | NOT deployed: <ref> is not the default branch`. The deploy decision no longer reads a job output, and `deploy-pages` can only publish the `github-pages` artifact, which is uploaded solely after the sanitise-and-verify step succeeded.

## `uv__close: Assertion 'fd > STDERR_FILENO' failed` / exit code 134 in a step that starts an orchestrator

Symptom: the manual stage, the scoped execution (job 8) or the review-correction loop (job 9b) aborts with `uv__close: Assertion 'fd > STDERR_FILENO' failed` and exit code 134 (SIGABRT) at the first child process it starts.
Cause (fixed): the credential hand-over (`ai-qa/lib/secret-handover.js`) closed stdin (`fs.closeSync(0)`) after reading the credentials. Descriptor 0 then became free, the next pipe libuv created for a child process was assigned descriptor 0, and closing that
handle trips libuv's assertion. The hand-over must never close descriptor 0, 1 or 2 (`credential-handover.test.js` guards this; the abort itself only occurs on Linux/macOS, so Windows runs of the old code did not show it).
