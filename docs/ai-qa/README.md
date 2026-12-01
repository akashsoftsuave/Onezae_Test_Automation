# AI QA platform — multi-agent, issue-driven QA for the OneZae Admin Panel

An issue labelled `ai-qa` triggers three **independent Claude sessions** that exchange only validated JSON artifacts:

```
 issue (ai-qa) ─▶ 1 validate-issue ─▶ 2 environment-preflight ─┐
                                    └▶ 3 claude-connectivity ───┼▶ 4 browser-connectivity ─▶ 5 manual-testing-agent
                                                                │                                   │
   10 publish-results ◀── 9 review-agent ◀── 8 automation-execution ◀── 7 automation-generation ◀── 6 validate-manual-artifacts
```

| Stage | Claude session? | Secrets it can see | What it can do |
|---|---|---|---|
| 1 validate-issue | no | none | authorise the actor, fetch the issue **as data**, validate the form |
| 2 environment-preflight | no | none | DNS, HTTPS, response, tunnel warning, auth requirement, host policy |
| 3 claude-connectivity | yes (probe) | Anthropic credential | auth, repo access, `CLAUDE.md` discovery, instruction/skill discovery, structured output |
| 4 browser-connectivity | probe | Anthropic credential | both browser modes over real MCP; then Claude must call the browser tools |
| 5 manual-testing-agent | **yes** | Anthropic + QA login (QA login only reaches the browser process) | browse the QA app, record evidence |
| 6 validate-manual-artifacts | no | secret *values* (leak scan only) | schema + evidence + audit + sanitisation gate, reports, manifest |
| 7 automation-generation-agent | **yes** | Anthropic only | map to existing coverage / minimal new automation → patch |
| 8 automation-execution | correction sessions only | QA login for Cucumber; Anthropic for corrections (separate scrubbed process) | scoped Cucumber run, classify, ≤ 2 corrections |
| 9 review-agent | **yes** | Anthropic only | independent audit, read-only on the repository |
| 10 publish-results | no | `GITHUB_TOKEN` only | deterministic eligibility decision, sticky issue comment, and a **draft** PR **only** for validated automation code changes |

## Publishing: comment always, pull request only for code

Job 10 first evaluates `ai-qa/lib/publish-decision.js` (`decidePublishing`) from facts - job results, validated artifacts and the
real `final.patch` - never from an agent's wording, and it runs **before** any branch, staging, commit, push or PR API call. It
fails closed: anything it cannot establish means `COMMENT_ONLY`. No module name appears in it, so Login, Customers, Dashboard,
Active Rides and every other registered module behave identically.

| Situation | Issue comment | Branch / commit / draft PR | Decision / PR status |
|---|---|---|---|
| Existing automation fully covers the requirements (`NO_CHANGES_EXISTING_COVERAGE`, empty patch) | yes | **no** | `COMMENT_ONLY` / `NOT_REQUIRED` |
| Only QA reports/artifacts exist; application defect without code change | yes | no | `COMMENT_ONLY` |
| Any gate failed or did not run: manual/automation validation, generation, scoped execution, review (rejected or not run), Claude usage limit or authentication, stopped early, patch or integrity check | yes | no | `COMMENT_ONLY` / `BLOCKED` |
| New or updated automation (`NEW_AUTOMATION` / `EXTENDED_EXISTING`) and every gate passed | yes | **yes, draft** | `COMMENT_AND_DRAFT_PR` / `ELIGIBLE` |
| Issue not authorised | existing authorisation policy | no | `COMMENT_ONLY` |

QA reports (requirement analysis, manual cases and results, defects, observations, locators, traceability, coverage, execution
results, review, manifests, sanitisation and quality-gate reports) are **never committed**. They stay in the workflow artifacts
(`ai-qa-manual-validated`, `ai-qa-automation`, `ai-qa-execution`, `ai-qa-review`, `ai-qa-publishing-decision`, ...) and the comment
links the run. The only thing that can ever be committed is the verified patch under `features/ pages/ step_definitions/ utils/`,
staged by explicit file name. The PR is always a draft and is never merged automatically.

Module testing (UI elements, functional checks and, only when the issue authorises it, CRUD on generated synthetic records with
verified cleanup) is generic across modules and needs no per-module secrets or login: see
[TEST_DATA_LIFECYCLE.md](TEST_DATA_LIFECYCLE.md). Pre-provisioned fixtures are an optional mechanism:
[SYNTHETIC_TEST_DATA.md](SYNTHETIC_TEST_DATA.md).

## Key design decisions

* **Runner: the Claude Code CLI (`claude -p`), not `claude-code-action`.** The action is a good fit for `@claude` chat and PR
  review, but this platform needs reviewable control over the pieces its safety depends on: `--strict-mcp-config` (only our MCP
  servers), `--permission-mode dontAsk` (anything not allow-listed is denied), `--json-schema` (structured final answers),
  `--max-turns` / `--max-budget-usd`, per-stage `--settings` (hooks) and an **explicit child environment**. The action's
  `workflow_dispatch` support is also marked "coming soon" in its docs. GitHub writes are performed by a separate job.
  (`anthropics/claude-code-action@v1` remains a valid alternative for the publishing/PR-review part.)
* **Independent sessions, artifact hand-off.** Every agent is its own process. Nothing is shared except files that were
  uploaded, downloaded, hash-verified and schema-validated (`ai-qa/schemas/`, `ai-qa/lib/`).
* **Evidence cannot be self-declared.** A guard hook (`ai-qa/hooks/browser-guard.js`) writes an audit log of every browser tool call
  *outside the model's control*. A `PASS`/`FAIL` is accepted only if its observations cite audit entries with the same tool.
* **The existing framework is untouched.** JavaScript CommonJS, Cucumber.js, Page Objects, constructor-only locators,
  delegation-only steps. Agents read `CLAUDE.md`, which imports the Copilot instructions and requires the Strict Automation Review
  skill. The AI QA work adds no wiring to the original `onezae-playwright.yml` (its separate, pre-existing edits for the
  Active Rides variables are part of the existing automation development, not of this platform).

## Browser modes

| Mode | What | Used when |
|---|---|---|
| `playwright-mcp` (primary) | `@playwright/mcp@0.0.86`, headless, `--isolated`, `--allowed-origins`, `--secrets` file, `--image-responses omit`, drives the runner's pre-installed Google Chrome | default |
| `controlled-adapter` (fallback) | `ai-qa/browser-adapter/` — an MCP server over the existing Playwright library; closed vocabulary (`browser_navigate/snapshot/click/type/press_key/wait_for/verify_visible/get_state/take_screenshot`), semantic targets only (role/label/text/placeholder/testid), no JS evaluation, no shell, origin-confined, masked screenshots | when MCP cannot load the login page or Claude cannot drive it |

Both expose `browser_*` tools, so the same agent instructions, guard and artifact schemas work with either.
`browser_evaluate`, `browser_run_code_unsafe`, file upload and network-inspection tools are never allowed.

## Artifacts (schema version `1.0.0`)

`requirements.json`, `manual-test-cases.json`, `manual-execution-results.json`, `browser-observations.json`,
`locator-catalog.json`, `defects.json`, `traceability-matrix.json`, `agent-handoff.json`, `artifact-manifest.json`, plus
`automation-result.json`, `execution-summary.json`, `review-result.json`, `preflight-report.json`, and the generated
`requirement-analysis.md`, `manual-test-cases.md`, `defect-report.md`. Each carries issue number, run id, commit SHA, module,
environment and schema version in `meta` (**stamped by the pipeline**, never by the model). A complete valid sample is in
`ai-qa/examples/manual-sample/`.

## Repository map

```
CLAUDE.md                          entry point; imports Copilot rules, requires the SKILL
.claude/agents/                    manual-testing-agent, automation-generation-agent, review-agent
.claude/skills/                    ai-qa-manual-testing, ai-qa-artifacts, ai-qa-review
.github/workflows/ai-qa-workflow.yml
.github/ISSUE_TEMPLATE/ai-qa-task.yml
ai-qa/config/                      modules.json (enabled modules, writable paths), limits.json (turns/budgets/timeouts)
ai-qa/schemas/                     JSON Schemas
ai-qa/lib/                         validators, sanitiser, URL policy, guard, runner, classifier, publishing logic
ai-qa/scripts/                     CLIs used by the workflow
ai-qa/browser-adapter/             controlled Playwright MCP server (fallback)
ai-qa/claude/                      per-stage Claude settings (hooks)
ai-qa/prompts/                     task prompts
ai-qa/requirements/, ai-qa/poc/    Login proof-of-concept inputs
ai-qa/tests/                       unit, integration, real-browser and end-to-end tests
docs/ai-qa/                        this documentation
```

## Setup (one time) — what a repository owner must do

1. **Commit and merge to the default branch** (`main`): `.github/workflows/ai-qa-workflow.yml`, `.github/ISSUE_TEMPLATE/ai-qa-task.yml`,
   `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, `ai-qa/`, `docs/ai-qa/`, `package.json`, `package-lock.json`, `.gitignore` **and the
   existing standards the agents must read**: `.github/copilot-instructions.md`, `.github/instruction.md`, `.github/instructions/`,
   `.github/skills/strict-automation-review/`, plus the Login automation (`features/`, `pages/`, `step_definitions/`, `support/`, `utils/`, `cucumber.js`).
   `issues` and `workflow_dispatch` events always run the *default-branch* copy of the workflow.
   (`.gitignore` previously excluded `.claude/` and `.github/skills/`; it now re-includes only what the workflow needs.)
2. **Create the `ai-qa` label** (Issues → Labels). Optionally create an **Environment** named `ai-qa` and add *required reviewers* — every job that
   touches secrets runs in it, so a human can approve each run.
3. **Settings → Actions → General → Workflow permissions:** tick *Allow GitHub Actions to create and approve pull requests* (needed to open the draft PR).
4. **Secrets** (repository or the `ai-qa` environment): `ANTHROPIC_API_KEY` (default auth), `QA_ADMIN_EMAIL`, `QA_ADMIN_PASSWORD`.
   Optional: `CLAUDE_CODE_OAUTH_TOKEN` (with variable `AI_QA_AUTH_METHOD=oauth_token`).
   Optional approved test inputs for modules that need them: `QA_RIDER_PHONE`, `QA_DRIVER_PHONE`. Like the admin credentials, the agent only ever
   types them **by name**; the browser layer substitutes the value, and the pipeline scans every artifact for them.
5. **Variables:** see the table below. At minimum `QA_BASE_URL`, `AI_QA_ALLOWED_HOST_PATTERNS`, `ADMIN_LANDING_PATH`.

| Variable | Required | Purpose |
|---|---|---|
| `QA_BASE_URL` (variable **or** secret) | yes | QA application origin. Never a production URL. |
| `AI_QA_ALLOWED_HOST_PATTERNS` | **yes** | e.g. `*.devtunnels.ms,*.ngrok-free.dev`. Empty ⇒ the platform **fails closed**. |
| `AI_QA_DENIED_HOST_PATTERNS` | recommended | e.g. your production hosts; beats the allow-list. |
| `ADMIN_LANDING_PATH` | yes (Login) | dashboard path used by the existing automation (e.g. `/dashboard`). |
| `AI_QA_ALLOWED_USERS` | optional | comma-separated logins; narrows who may trigger runs (write access is always required). |
| `AI_QA_ALLOWED_ENVIRONMENTS` | optional | default `QA`. |
| `AI_QA_AUTH_METHOD` | optional | `api_key` (default), `oauth_token`, `gateway_token` (see SECURITY). |
| `AI_QA_MODEL` | optional | passed to `--model`; unset = CLI default. |
| `AI_QA_MAX_BROWSER_ACTIONS` | optional | default 120. |
| `AI_QA_RETENTION_DAYS` | optional | artifact retention, default 14. |
| `AI_QA_BROWSER_NO_SANDBOX` | optional | `true` only if Chrome's sandbox fails on a runner image. |
| `UPLOAD_FAILURE_MEDIA` | optional | `true` uploads raw failure screenshots/videos of the **existing** pipeline as a separate 14-day artifact (never to Pages). Default off. |
| `AI_QA_ALLOW_PRIVATE_NETWORK` | optional | `true` only on a self-hosted runner that must reach private addresses. |
| `LOGIN_NAVIGATION_TIMEOUT_MS`, `BROWSER`, `HEADLESS`, `SLOW_MO`, … | optional | already used by the existing CI. |

## Testing other modules (Customers, Fleets, Payments, ...)

Any module registered in `ai-qa/config/modules.json` can be tested; requirements can be inline in the issue, in repository
documents, or both; automation is created for modules that have none. See **`MODULES.md`** for registration, the issue form,
the validation verdicts (`ACCEPTED`, `UNSUPPORTED_MODULE`, `INVALID_REQUIREMENTS`, `MISSING_REQUIREMENT_DOCUMENT`, `DUPLICATE`,
`UNAUTHORIZED`, `BLOCKED_CONFIGURATION`) and how to re-run.

## Triggering the first run (Login proof of concept)

1. Create the issue from the template **AI QA task**, or paste `ai-qa/poc/login-poc-issue-body.md`:
   ```bash
   gh issue create --title "[AI QA] Login: proof of concept" --label ai-qa --body-file ai-qa/poc/login-poc-issue-body.md
   ```
   (If the body is pasted outside the template, keep its `### Heading` structure — it is what the parser reads.)
2. The workflow starts on `issues: opened/labeled`. For a recovery or test run:
   ```bash
   gh workflow run "AI QA Workflow" -f issue_number=<N> -f stop_after=preflight   # connectivity only
   gh workflow run "AI QA Workflow" -f issue_number=<N> -f stop_after=manual      # through manual validation
   gh workflow run "AI QA Workflow" -f issue_number=<N>                            # full
   ```
3. Watch the run; the sticky comment on the issue is updated at the end (it is also produced when a stage fails, so blockers are visible).
4. Review the **draft** PR (if any). Nothing is merged and the issue is never closed automatically.

> PRs/commits created with `GITHUB_TOKEN` do not trigger other workflows (GitHub's rule). Close/reopen the PR or push a commit to run your normal CI on it.

## Self-hosted runner option (private application access)

GitHub-hosted Linux runners are the supported default. If the QA application is only reachable from a private network, register a
dedicated **ephemeral, isolated** self-hosted runner with a label, change `runs-on:` of jobs 2, 4, 5 and 8 to that label, and set
`AI_QA_ALLOW_PRIVATE_NETWORK=true`. Requirements: Linux, Node 22, Google Chrome, `gh`, no other workloads, no persistent credentials,
network egress limited to the QA host and `api.anthropic.com`. **This repository does not create or configure runner infrastructure.**

## Running the platform's own tests

```bash
npm ci
npx playwright install chromium     # once (the adapter tests drive a real browser)
npm run ai-qa:test                  # unit + integration + real-browser + end-to-end (fake agents)
npm run test:dry-run                # existing framework still binds
```

More: [SECURITY.md](SECURITY.md) · [TROUBLESHOOTING.md](TROUBLESHOOTING.md) · [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)
