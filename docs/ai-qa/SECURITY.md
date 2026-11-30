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
| Cost / runaway | per-stage `--max-turns`, `--max-budget-usd`, job timeouts, browser-action budget (guard + adapter), ≤ 2 corrections, one run per issue | `limits.json`, workflow | `runtime.test.js`, `pipeline.test.js` |
| Retention | explicit `retention-days` (default 14) | workflow | `platform.test.js` |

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
