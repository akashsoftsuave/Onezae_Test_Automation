# AI QA platform — security model and checklist

**Threat model.** Everything an agent reads is attacker-influenced: issue text, referenced documents, requirement files, and every
byte shown in the browser. The model may be manipulated by it (prompt injection). Controls therefore do not rely on the model behaving.

## Controls (and where they are enforced / tested)

| Concern | Control | Enforcement | Test |
|---|---|---|---|
| Who may trigger | repo permission `write`/`maintain`/`admin` **and** optional `AI_QA_ALLOWED_USERS`; checked in job 1 before any secret exists | `ai-qa/lib/authorize.js`, `authorize-actor.js` (fails closed) | `platform.test.js` |
| Secret exposure | job 1/2/10 hold no secrets; secrets only in jobs using `environment: ai-qa` | workflow structure | `platform.test.js` ("secrets are confined…") |
| Issue text → shell | issue is fetched by a script into **files**; no `${{ }}` in any `run:` | `fetch-issue.js`, env-only wiring | `platform.test.js` ("untrusted text…") |
| Injection via issue | parsed as inert data; control/bidi characters stripped; length caps; allow-listed module/environment; references limited to repo roots or same-repo GitHub links | `lib/issue.js` | `core.test.js` |
| Production URL | `QA_BASE_URL` must be https, match `AI_QA_ALLOWED_HOST_PATTERNS`, not match `AI_QA_DENIED_HOST_PATTERNS`, no credentials, no IP literal; **empty allow-list = deny** | `lib/origins.js`, preflight, guard, adapter | `core.test.js`, `pipeline.test.js` |
| SSRF / private network | resolved addresses must be public unless `AI_QA_ALLOW_PRIVATE_NETWORK=true` (self-hosted) | `lib/preflight.js` | `pipeline.test.js` |
| Browser egress | Playwright MCP `--allowed-origins` (documented as *not* a boundary) **plus** the guard hook (rejects off-origin `browser_navigate`) **plus** adapter route-level blocking | `lib/guard.js`, `controller.js` | `runtime.test.js`, `browser.test.js` |
| Arbitrary code via browser | no `browser_evaluate` / `browser_run_code_unsafe` / file upload / network-inspection; adapter has a closed vocabulary and no selector/JS input | `--allowedTools`, guard, adapter | `runtime.test.js`, `browser.test.js` |
| Tool permissions | `--permission-mode dontAsk` + explicit allow-list per stage + deny-list (`WebFetch`, `git push`, `gh`, `curl`, `.env`, `.github/`, `.claude/`, `ai-qa/`, `support/`, `package*.json`) ; never a bypass mode | `lib/claude-runner.js` | `runtime.test.js` |
| MCP isolation | `--strict-mcp-config`: only the generated config; local pinned binaries (no `npx` at run time); `enableAllProjectMcpServers: false` | runner, settings | `runtime.test.js` |
| Credentials in the model | Claude child gets a **scrubbed environment** (no QA creds, no `GITHUB_TOKEN`, no `ANTHROPIC_AUTH_TOKEN` unless explicitly selected). QA creds reach only the browser MCP process via a 0600 file outside the workspace; the agent types them **by name**; responses show `<secret>NAME</secret>` | runner, `mcp-config.js`, adapter | `runtime.test.js`, `browser.test.js`, `e2e.test.js` |
| Sensitive screenshots | none after authentication or while credentials are on screen; adapter masks inputs; filenames forced into the evidence folder | guard + adapter | `runtime.test.js`, `browser.test.js` |
| Sensitive artifacts | scan of every text artifact for configured secret values, tokens, auth headers, storage state, e-mail, phone; `.zip/.webm/.har/storage-state` rejected; PNG validated | `lib/cross-validate.js`, `lib/sanitize.js` | `pipeline.test.js` |
| Fabricated evidence | audit log written by the guard; observations must cite real, successful audit entries with the same tool; PASS/FAIL need visible-state evidence | `lib/cross-validate.js` | `pipeline.test.js`, `e2e.test.js` |
| Tampered hand-off | manifest hashes re-verified before each downstream agent; invalid manual artifacts never reach agents or comments | `verify-manifest.js`, `lib/comment.js` | `e2e.test.js` |
| Code changes | agents never commit/push; changes exported as a patch limited to `features/ pages/ step_definitions/ utils/`; no deletes, renames, symlinks, binaries, executables; re-verified before apply and in the publisher | `lib/patch-tools.js` | `pipeline.test.js` |
| Write access | only job 10; no Claude/QA secret; installs nothing; draft PR only; no merge, no force-push, no issue close, no GitHub Pages | workflow + `publish.js` | `platform.test.js` |
| Data operations and records | issues are read-only unless their testing scope authorises create/update/delete; only records the scenario created (`AUTOQA-`) can be changed; guards required in generated page objects; verified cleanup; no per-module login | `lib/authorized-operations.js`, `support/testRecords.js`, `lib/patch-gate.js`, `lib/stage-validate.js` | `test-data-lifecycle.test.js` (see `TEST_DATA_LIFECYCLE.md`) |
| Optional synthetic fixtures | generated code cannot read `process.env` or name `QA_SYNTHETIC_*`; approved values come only from the trusted, patch-protected `support/syntheticData.js`; missing fixtures BLOCK scenarios; values are redacted everywhere; secrets reach only the two job-8 steps | `support/syntheticData.js`, `lib/patch-gate.js`, `lib/patch-tools.js` | `synthetic-data.test.js` (see `SYNTHETIC_TEST_DATA.md`) |
| Pull-request eligibility | decided once, before any git action, from facts (job results, validated artifacts, the real patch), fail-closed; QA reports are never committed; only the verified patch is staged, by file name | `lib/publish-decision.js`, `lib/publish.js` | `publish-decision.test.js` |
| Cost / runaway | per-stage `--max-turns`, `--max-budget-usd`, job timeouts, browser-action budget (guard + adapter), ≤ 2 corrections, one run per issue | `limits.json`, workflow | `runtime.test.js`, `pipeline.test.js` |
| Retention | explicit `retention-days` (default 14) | workflow | `platform.test.js` |

## Manual-artifact quality gate (added after run 46594267005)

| Concern | Control | Enforcement | Test |
|---|---|---|---|
| The agent cannot self-check for secret *values* (it never has them) | after the agent finishes, `run-stage.js` runs the same validator as the CI gate **with the real configured secret values**, before anything is uploaded | `lib/artifact-gate.js` | `artifact-gate.test.js`, `e2e.test.js` |
| Credential-class leaks (configured secret, API key, JWT, bearer, auth header, storage state, private key) | never "corrected": the stage is `INVALID`, the file is quarantined and redacted by the existing step, downstream agents do not run | `CREDENTIAL_CATEGORIES` | `artifact-gate.test.js`, e2e `leak-credential` |
| Personal data (e-mail, phone) in JSON text fields | at most `maxArtifactCorrectionAttempts` (2) correction sessions in `manualCorrection`: no browser tool, ≤ 20 turns, ≤ $1 each, read-only audit log and screenshots; the request contains **file, JSON path and category only** | `claude-runner.js` policy, `limits.json` | `artifact-gate.test.js` |
| A correction that falsifies evidence or results | after each session the pipeline proves nothing protected moved (browser audit log and screenshot bytes, ids, statuses, timestamps, evidence/defect/traceability references, ordering) and, for leak fixes, that **only the flagged fields** changed. Otherwise the pre-correction files are restored and the stage is `INVALID`. `FAIL` can never become `PASS`; failed cases cannot be dropped | `protectedFingerprint`, `changedPaths` | seven attack cases in `artifact-gate.test.js`, e2e `leak-bad-fix` |
| Audit trail | `artifact-gate.json` records, per attempt, the outcome and the changed JSON **paths** (never values) and keeps the original findings | `runGateWithCorrections` | e2e `leak-manual` |
| Detection provenance | `sanitization-report.json` lists file, JSON path and rule for every redaction; configured secrets are named by variable, never by value | `lib/quarantine.js`, `lib/artifact-scan.js` | `artifact-gate.test.js` |
| Optional approved test inputs | `QA_RIDER_PHONE` / `QA_DRIVER_PHONE` are typed **by name** through the browser layer (like the admin credentials) and are also scanned for as secrets | guard, adapter, schema | `artifact-gate.test.js` |
| Invalid output presented as approved | `ai-qa-manual-validated` is uploaded **only** when validation succeeded; a failed run uploads only `ai-qa-manual-validation-report` (manifest, gate history, quarantine report) | workflow | `artifact-gate.test.js` |

Nothing above relaxes a sanitizer rule, disables the sanitizer or the validation job, or lets an unvalidated artifact reach the automation agent. If the local gate passes, the quarantine step and job 6 still run unchanged.

## Authentication options (Anthropic)

| `AI_QA_AUTH_METHOD` | Credential | Notes |
|---|---|---|
| `api_key` *(default)* | secret `ANTHROPIC_API_KEY` | recommended for CI |
| `oauth_token` | secret `CLAUDE_CODE_OAUTH_TOKEN` | subscription-based token |
| `gateway_token` | secret `ANTHROPIC_AUTH_TOKEN` + variable `ANTHROPIC_BASE_URL` | **only** when the owner explicitly selects it; never used implicitly |
| Bedrock / Vertex / Foundry (OIDC, workload identity) | — | supported by Claude Code but **not wired** here; would need `id-token: write` on the Claude jobs |

If the chosen credential is missing the platform reports **PENDING_CONFIGURATION** (connectivity jobs pass, agent jobs are skipped, the
issue comment lists the blocker).

## Local `ANTHROPIC_AUTH_TOKEN` audit (performed during implementation)

The token was **not used, read or copied**. Checked without printing any value: not present in this shell's environment; no `env`
block in project or user `settings.json`; `.env` (git-ignored, never tracked) contains no Anthropic variable; no tracked file or any
commit in history contains `ANTHROPIC_AUTH_TOKEN` or an `sk-ant-` string. Not inspected: Windows user/system environment variables and
other tools' configs (for example `~/.continue/config.yaml`). **If a real token was ever committed or pasted into a tracked file, rotate it immediately** and
purge history; none was found in this repository.

## Security checklist before the first run

- [ ] `ANTHROPIC_API_KEY` is a dedicated, spend-limited key stored as a secret (not the local developer token).
- [ ] `QA_ADMIN_*` is a **QA-only** low-privilege account on a non-production tenant.
- [ ] `AI_QA_ALLOWED_HOST_PATTERNS` lists only QA hosts; `AI_QA_DENIED_HOST_PATTERNS` lists production hosts.
- [ ] Environment `ai-qa` has required reviewers (recommended) and holds the secrets.
- [ ] Only trusted people have write access / are in `AI_QA_ALLOWED_USERS`; maintainers read an issue before labelling it `ai-qa`.
- [ ] Branch protection on `main` requires review (agents open **draft** PRs only; nothing auto-merges).
- [ ] Actions are pinned to major versions today — pin to commit SHAs for stricter supply-chain control.
- [ ] After the first run, download the artifacts and confirm no credential or personal data is present.

## Known limitations

* Playwright MCP's `--secrets` masking is "a convenience and not a security feature" (upstream wording): the guard, the scrub and the artifact scan are the real controls.
* Subresource requests (e.g. the SPA calling its API on another origin) are not blocked — only top-level navigations are confined.
* Screenshots after authentication are disabled by policy; evidence is the sanitised accessibility snapshot.
* A model that is manipulated can still write *misleading text* into an artifact; evidence cross-checks and the independent review reduce, not eliminate, that risk. Human review of the draft PR is mandatory.

## Pre-commit review hardening (added after the final security review)

| Finding | Fix | Test |
|---|---|---|
| Generated automation runs in the job that holds QA credentials; patch verification checked paths only | Added-line **content gate** (`lib/patch-gate.js`) in every patch verification (export, execution, review, publish): no process/network/filesystem modules, no `fetch`/WebSocket, no `eval`/`spawn`, no `process.env` wholesale or non-approved variables, no `storageState`/cookies/authorization, no hard-coded URLs, no secret-like strings | `hardening.test.js` |
| The Cucumber child inherited the whole job environment (incl. `ANTHROPIC_API_KEY`) | `buildTestEnv` drops Anthropic/Claude/GitHub/Actions/cloud credentials; QA variables the framework needs are kept | `hardening.test.js` |
| Raw artifacts were uploaded before validation and sanitisation | `sanitize-dir.js` runs `if: always()` before every upload of agent/execution/preflight output: secrets, tokens, auth headers, e-mail and phone are redacted, forbidden files (video, trace, HAR, archives, storage state, keys) and unknown binaries are removed, and only **file names** are recorded. Any redaction/removal makes manual validation fail (the agent leaked) and the step is mandatory in CI | `hardening.test.js`, `e2e.test.js` |
| The execution job did not apply the QA host policy | `run-scoped-tests.js` enforces `AI_QA_ALLOWED_HOST_PATTERNS` / `DENIED` before any test runs | `hardening.test.js` |
| Documented gateway authentication was not wired | credentials reach a step **only** when the matching `AI_QA_AUTH_METHOD` is selected (`api_key` default, `oauth_token`, `gateway_token` with `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL`) | `hardening.test.js` |
| `zod@4.4.3` (new dependency) had a high advisory | pinned `zod@4.6.7`; `npm audit` now equals the pre-existing baseline (3 moderate in `@cucumber/cucumber`/`glob`/`minimatch`) | audit |
| Reference sample's screenshot was git-ignored | `.gitignore` negation; test validates the committed sample and that none of its files is ignored | `pipeline.test.js` |

**Residual risk (accept or mitigate):** generated tests execute with QA credentials in the environment and with open network egress on a GitHub-hosted runner. The content gate and the mandatory human review of the **draft PR** are the controls; use a dedicated, low-privilege QA account, and consider an egress-restricted self-hosted runner.
**Existing automation** (e.g. `OnezaeApiClient`) performs network calls by design; the gate scans only lines the agent adds.
**Pages:** the AI QA workflow never uses GitHub Pages. The existing `onezae-playwright.yml` was hardened separately: push runs only on `main` (the verified default branch), tests and Pages deployment are separate jobs, only the deploy job has `pages: write` / `id-token: write` and it holds no QA credentials, and what is published is a **sanitised** report (`.github/scripts/report-safety.js`: failure screenshots, videos, HTML attachments, e-mail, phone, tokens, credentials and QA URLs removed from a copy of the Cucumber JSON; HTML regenerated by the existing `support/report.js`; the site is verified before upload). Raw failure screenshots/videos are uploaded only when the repository variable `UPLOAD_FAILURE_MEDIA` is `true`, and never to Pages. Also restrict the `github-pages` **environment** to `main` in repository settings.

## Credential isolation of the jobs that run agents and QA credentials together (manual stage, scoped execution, job 9b)

**Threat.** Three steps hold the QA credentials *and* host Claude sessions: the manual stage, the scoped execution (failure corrections) and the review-correction loop. An agent
session can be steered by untrusted text (issue, page content, generated code). If it can read the QA credentials it can exfiltrate them (for example through code that
`npm run test:dry-run` executes). Documented Claude Code behaviour makes the *environment of the parent process* the weak point: a bare `Read` allow rule pre-approves reads outside the
working directory, read-only commands (`cat`, `ls`, read-only `git`) need no allow rule, and `git diff --no-index` reads arbitrary files, so `/proc/<ppid>/environ` is reachable.

**Layers (none is relied on alone):**
1. *No credentials in the orchestrator's environment.* The three steps start their orchestrator with `exec env -u <QA variables>` and pass the values over stdin (`lib/secret-handover.js`, base64 lines, approved
   names only). The values live in the process's memory and in `process.env` at runtime, which does not change `/proc/<pid>/environ`. `exec` leaves no shell that holds the variables as a parent.
2. *Scrubbed session environment.* `claude-runner.js` builds the session's environment from a closed list plus the ONE selected Claude credential; credential-looking `AI_QA_*` names are dropped; the same environment is what a Bash subprocess inherits.
3. *Evidence at rest.* Raw output of an execution (reports, screenshots, videos) is removed or sanitised (`lib/evidence-guard.js`) before any later session, instead of only at the end of the job.
4. *Tool policy.* `permissions.blockReadsOutsideWorkingDirectories` in every `ai-qa/claude/settings.*.json`; denials for `/proc`, `/sys`, `/etc`, `/run`, raw output directories, `--no-index` and `environ`; `git diff` only in exact forms; no unrestricted Bash, network or sub-agent tool.
5. *Generated test code* runs with `buildTestEnv`: no Claude credential, GitHub/runner token, cloud key or any `*_TOKEN/_SECRET/_API_KEY/_PASSWORD/DATABASE_URL`-like name; only the approved `QA_*` variables.
6. Job `review-correction` is read-only (`contents: read`), has no GitHub token expression, no `id-token`, and checks out with `persist-credentials: false`.

**Tests:** `ai-qa/tests/credential-isolation.test.js`, `credential-handover.test.js` (real runner + probe binary, the workflow's real launcher text in a real shell, workflow structure). Each protection was removed in turn and the tests failed.

**Residual risk (be explicit).**
* Code the agent writes runs during `npm run test:dry-run` with the session's environment, which contains the agent's OWN Claude credential and has network access. That is not a QA credential, but it is a pre-existing exposure of the Claude credential itself. Use a dedicated, spend-limited key.
* The deny rules and `blockReadsOutsideWorkingDirectories` are documented Claude Code features that cannot be exercised without a model; they are verified here only as configuration. Bash pattern rules are best-effort by their own documentation.
* The launcher protects the orchestrator's *environment*. A same-user process can still try other `/proc/<pid>` files (memory) of a credential-holding process; on GitHub-hosted Ubuntu runners ptrace restrictions (Yama) normally prevent this, but that is a runner property, not something this repository enforces.
* `QA_BASE_URL` (a variable or secret) is treated as configuration, not as a credential.
* The strongest isolation is a separate job or OS user per agent session; it was not introduced (no workflow redesign).
