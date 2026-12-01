# AI QA platform — implementation status

Legend: `NOT_IMPLEMENTED` · `IMPLEMENTED` (code exists, not exercised) · `LOCALLY_VERIFIED` (exercised here with real code/browsers, model replaced where stated) ·
`CI_VERIFIED` (a real GitHub Actions run succeeded) · `PENDING_CONFIGURATION` (needs credentials/settings only the owner can supply) · `BLOCKED`.

> **Nothing is `CI_VERIFIED`.** No workflow run has happened (nothing was pushed). Items needing real Claude credentials, GitHub
> permissions or the QA application are listed as runtime-verification blockers below — they are *not* unimplemented.

Last local validation (this machine, Windows 11, Node 24, `claude` 2.1.332, Playwright 1.64, `@playwright/mcp` 0.0.86):
`npm run ai-qa:test` → see "Local validation results" at the bottom. `npm run test:dry-run` → 6 scenarios / 37 steps bind (existing Login suite unchanged).

## Deployment note

`issues` (opened/labeled) events always run the workflow from the **default branch**, while `workflow_dispatch` runs the ref you choose. The corrections must therefore be on `main` for label-triggered runs and on the dispatched branch for manual runs. At the time of writing `main` is two commits behind `feature/ai-qa-module-registry` (module registry), so a label-triggered Customers run would use a workflow that does not know the module.

## Components

| # | Component | Status | Evidence / what remains |
|---|---|---|---|
| 1 | `CLAUDE.md` + import of Copilot instructions, mandatory SKILL / `.github/instruction.md` reading | LOCALLY_VERIFIED (static) | content/links tested; **that Claude actually loads it** is checked by job 3 (marker, instruction first line, skill name) → CI |
| 2 | Agents (`.claude/agents/*`) and skills (`ai-qa-manual-testing`, `ai-qa-artifacts`, `ai-qa-review`) | LOCALLY_VERIFIED (static) + the real `claude` accepted `--agent <name>` | front-matter + references tested; behaviour is model-dependent → CI |
| 3 | Issue template `ai-qa-task.yml` | LOCALLY_VERIFIED (YAML + all fields) | renders on GitHub only after merge to default branch |
| 4 | Workflow `ai-qa-workflow.yml` (10 jobs, permissions, concurrency, artifacts, gating) | IMPLEMENTED; structure LOCALLY_VERIFIED | 10 structural tests; **never executed on GitHub** (YAML semantics, `environment: ai-qa`, action inputs) |
| 5 | Issue parsing/validation, untrusted-input handling, reference resolution | LOCALLY_VERIFIED | unit tests incl. hostile content; `gh api` reference fetch paths use injected fakes only → CI |
| 6 | Actor authorisation (`gh api …/permission`, allow-list) | LOCALLY_VERIFIED (logic, fail-closed CLI) | real `gh` call → CI |
| 7 | Environment preflight (DNS, HTTPS, response, tunnel warning, auth requirement, identity, host policy) | LOCALLY_VERIFIED with injected resolver/fetcher | **real devtunnels/ngrok URLs were not tested** (not reachable/known from here) → CI |
| 8 | Claude connectivity (auth, repo access, CLAUDE.md, instructions, structured output) | IMPLEMENTED; runner LOCALLY_VERIFIED | real `claude 2.1.332` accepted all flags and reached the API step; a live answer needs a key → **PENDING_CONFIGURATION** |
| 9 | Browser mode A: Playwright MCP (headless, isolated, pinned) | LOCALLY_VERIFIED | real MCP protocol + real Chrome against a local login page, incl. tunnel interstitial, secret placeholders; Claude→tool invocation → PENDING_CONFIGURATION |
| 10 | Browser mode B: controlled Playwright adapter (MCP server) | LOCALLY_VERIFIED | 7 real-browser tests: iterative interaction, masking, origin confinement, closed vocabulary, budget, isolation; and over MCP stdio |
| 11 | Guard hook (origin/tool/budget/screenshot policy, audit log) | LOCALLY_VERIFIED against simulated payloads | exact hook payload/response shapes (`tool_use_id`, `updatedInput`, `additionalContext`, `PostToolUseFailure`) are unverified against a live session → CI |
| 12 | Claude runner (flags, scrubbed env, auth methods, budgets, timeouts) | LOCALLY_VERIFIED (fake `claude` + real binary arg parsing) | `--max-turns` is not in `claude --help` 2.1.332 but is documented by the official action docs → confirm in the connectivity job |
| 13 | JSON schemas ×9 required (+ extras) and validators, cross-file/evidence/audit checks | LOCALLY_VERIFIED | unit + e2e tests; fabricated/missing evidence rejected |
| 14 | Sanitiser / secret scan / forbidden artifacts / pre-upload quarantine / patch content gate | LOCALLY_VERIFIED | added by the pre-commit security review |
| 15 | Manual testing stage (`run-stage manual`, stamping, finalise, reports, manifest) | LOCALLY_VERIFIED with a **scripted fake agent** | model behaviour (quality of test plans, honesty of results) → CI |
| 16 | Automation generation stage (mapping/patch export/validation) | LOCALLY_VERIFIED with a fake agent | same |
| 17 | Patch verification/export/apply | LOCALLY_VERIFIED (real git) | |
| 18 | Scoped execution via the existing Cucumber runner + reports | LOCALLY_VERIFIED | the real Login suite (5 scenarios) passed against a local stand-in app through `support/run-tests-with-report.js`; **never run against the real OneZae QA app** |
| 19 | Failure classification + ≤ 2 bounded corrections | LOCALLY_VERIFIED | app defects never trigger a correction; automation defects do, without QA credentials |
| 20 | Review stage + validation | LOCALLY_VERIFIED with a fake agent | |
| 21 | Publishing: deterministic eligibility (`COMMENT_ONLY` vs `COMMENT_AND_DRAFT_PR`), comment, branch, draft PR for code changes only | IMPLEMENTED; decision matrix, mutation-checked, LOCALLY_VERIFIED (unit + e2e dry-run, fake `gh`); fixes run 46619169750 / PR #6 | real push/PR/comment → CI; requires "Allow Actions to create PRs" → PENDING_CONFIGURATION |
| 21b | Optional approved fixtures: trusted interface, protected path, BLOCKED scenarios, redaction, preflight | IMPLEMENTED; LOCALLY_VERIFIED with the real Cucumber runner and hooks | the two `QA_SYNTHETIC_*` secrets are OPTIONAL (only fixture-tagged scenarios); not run in CI |
| 21c | Module testing with generated synthetic data: issue-authorised operations (read-only default), UI checklist, CRUD lifecycle, owned-record guard, verified cleanup, manual `operation`/`coverage`/`cleanup` fields | IMPLEMENTED; LOCALLY_VERIFIED (unit tests, mutation-checked, real Cucumber run through the hooks) | agent behaviour (does the model follow the new instructions?) and the real QA app (CRUD controls, cleanup) → CI; Customers requirement documents (A-4.5, SOW 5.4) are not in the repository |
| 21d | Report-only PR regression (issue 3 → PR #6, issue 5 → PR #7 and #8): deterministic eligibility, no report is ever committed, three layers against `PASSED` with 0 scenarios (execution stage, run-time missing-file check, publisher evidence check), failed/missing patch blocks execution, real-git test that the approved patch is what is committed | IMPLEMENTED; LOCALLY_VERIFIED, including a replay of the real artifacts of run 46633935308 | **uncommitted**: the deployed platform (848f9da) still has the old behaviour until the corrections are committed and pushed; not CI_VERIFIED |
| 22 | Documentation, security checklist, troubleshooting | IMPLEMENTED | |
| 23 | Self-hosted runner support | IMPLEMENTED (documented, `AI_QA_ALLOW_PRIVATE_NETWORK`) | **no runner infrastructure created** (not authorised) |
| 24 | Login proof of concept issue + requirement docs | IMPLEMENTED | parsed and executed end-to-end locally with fake agents |

## Runtime-verification blockers (need the owner)

1. **Commit + merge to the default branch.** Many required files are currently *untracked or ignored* in this repo: the new platform, `CLAUDE.md`,
   `.claude/agents|skills`, **and the existing Copilot standards** (`.github/copilot-instructions.md`, `.github/instructions/`, `.github/skills/…`, the Login/Dashboard/ActiveRides
   automation, `support/hooks.js` changes, `utils/OnezaeApiClient.js`). Without them in the checkout, agents cannot read the rules and the Login suite will not bind. (`.gitignore` was adjusted.)
2. **`ANTHROPIC_API_KEY`** (or the chosen method's secret) — Claude connectivity stays `PENDING_CONFIGURATION` until set.
3. **QA application access from a GitHub-hosted runner**: `QA_BASE_URL`, `AI_QA_ALLOWED_HOST_PATTERNS`, `QA_ADMIN_EMAIL/PASSWORD`, `ADMIN_LANDING_PATH`; the tunnel must be running and reachable from GitHub.
4. GitHub settings: `ai-qa` label, (optional) `ai-qa` environment, "Allow GitHub Actions to create and approve pull requests".
5. A first real run to confirm the unverified assumptions listed in the checklist below.

## Runtime verification checklist (do in this order; tick as each is observed in a real run)

- [ ] `workflow_dispatch` with `stop_after=preflight`: jobs 1–4 green; `ai-qa-preflight-*` artifacts present.
- [ ] Job 1 logs `authorization: GRANTED`; an account without write access gets `DENIED` and **no** comment.
- [ ] Job 2: DNS/HTTPS/response PASS for the tunnel URL; tunnel warning reported as WARN (if shown).
- [ ] Job 3: all five checks PASS (`Nonce echo`, `Repository access`, **`CLAUDE.md discovery`**, `Project instruction/skill discovery`, `Structured output`).
- [ ] Job 4: both browser modes PASS; **`Claude -> browser tool invocation` PASS** with an audit log showing navigate + snapshot; chosen mode recorded.
- [ ] Hook contract: `ai-qa-manual-raw/audit/browser-audit.jsonl` contains `call` **and** `result` lines with `toolUseId`; Claude's context received `[AI-QA audit] … auditSeq N`; a forced off-origin navigation is denied.
- [ ] `stop_after=manual`: manual artifacts validate; every PASS/FAIL cites audit-backed observations; no screenshot after login; no secret in any artifact (download and grep).
- [ ] Playwright MCP `--secrets`: the agent typed `QA_ADMIN_PASSWORD` by name and login actually succeeded (LOGIN-003 PASS with a dashboard snapshot).
- [ ] `--max-turns` / `--max-budget-usd` honoured (look for `error_max_turns` behaviour in a deliberately low-limit dry run).
- [ ] Job 7 maps the five scenarios to `@LOGIN-001…005` (existing coverage), produces an **empty** patch and no duplicate scenarios.
- [ ] Job 8 runs exactly those five scenarios (log shows `--tags "@LOGIN-001 or … @LOGIN-005"`), reports in `ai-qa-execution`; failures (if any) classified sensibly.
- [ ] Job 9 review result is schema-valid; any real product defect is *not* turned into `CHANGES_REQUIRED`.
- [ ] Job 10: sticky comment created, then **updated** on a second run; with existing coverage sufficient (issue 3, Login) the comment says `COMMENT_ONLY` / `NOT_REQUIRED` and **no** branch, commit or PR exists; a run with new validated automation gets a draft PR containing only `features/ pages/ step_definitions/ utils/` files; `ai-qa-publishing-decision` is uploaded; no merge, issue stays open.
- [ ] Concurrency: two quick label events for one issue serialise instead of running in parallel.
- [ ] Artifact retention and sizes are as expected; nothing was published to GitHub Pages.

## Known limitations

* The Playwright MCP package pins an **alpha** Playwright build (`1.66.0-alpha-…`) as a hard dependency; the repository's own Playwright is 1.64. They coexist (separate copies), and MCP drives the runner's installed Chrome, so no second browser download is needed.
* The existing Login steps/page object contain pre-existing rule deviations (assertions and data generation in `AdminLogin.steps.js`; a locator created inside `isAuthenticatedNavigationVisible` in `AdminLoginPage.js`). The platform *reports* them; it does not rewrite them.
* `LOGIN-006` (session refresh) is intentionally outside the five-scenario proof-of-concept.
* Post-authentication screenshots are disabled by policy.
* GitHub Actions are pinned to major versions, not SHAs.
* Costs are bounded per stage but not previewed; review `ai-qa/config/limits.json` before wide use.

## Local validation results

| Check | Result |
|---|---|
| `npm run ai-qa:test` | **111 / 111 passed** in the working tree AND in a simulated clean checkout (fresh `npm ci`), 0 skipped, ~70 s |
| Real browser tests | adapter (7) + both modes over MCP stdio incl. tunnel interstitial (4), against a local stand-in login app |
| End-to-end (fake agents, real scripts, real Cucumber in an isolated temp repo) | happy path; fabricated evidence blocked; extended coverage + patch; automation defect → 1 correction; application defect → no correction |
| Existing Login suite through the scoped runner | 5 scenarios / 29 steps passed against the stand-in app; HTML + JSON reports generated |
| `npm run test:dry-run` (existing framework) | 6 scenarios / 37 steps bind, unchanged |
| Real `claude` 2.1.332 argument acceptance (no credentials, dead API URL, empty HOME) | all flags and `--agent`, `--settings` hooks, `--mcp-config` (both modes) accepted; failed only at the API call (ECONNREFUSED), as expected |
| Manual-artifact quality gate, bounded corrections, status vocabulary (added after run 46594267005) | **LOCALLY_VERIFIED** with a scripted fake `claude`: gate, 7 rejection attacks, correction limit, credential hard-stop, end-to-end leak → correct → validate; **not CI_VERIFIED**. Whether a real model follows the new hygiene rules and the correction prompt is unverified until a real run. |
| Module registry, inline requirements, validation verdicts (added after the Login-works / Customers-skipped incident, issue 5) | **LOCALLY_VERIFIED** (`ai-qa/tests/module-registry.test.js`, 26 tests, real parser/verdict scripts); root cause confirmed by reproduction with the real parser (`Target module "Customers" is not a registered module`). **Not CI_VERIFIED**: the fix has not run on GitHub; issue 5 must run to `ACCEPTED` and complete in Actions first. |
| Not executed | any GitHub Actions run, any real Claude model call, the real OneZae QA application |
