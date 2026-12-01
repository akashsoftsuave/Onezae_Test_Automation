---
name: ai-qa-artifacts
description: The artifact contract of the AI QA workflow — file names, JSON schemas, ID formats, evidence rules, cross-file consistency checks and the validation command. Use whenever producing or consuming ai-qa-out artifacts.
---

# AI QA artifact contract

Artifacts are the **only** channel between agents. They are validated by `ai-qa/lib/*` against the JSON Schemas in `ai-qa/schemas/` (versioned `schemaVersion: "1.0.0"`).

**Do not guess shapes.** Read the schema for the file you are writing (`ai-qa/schemas/<name>.schema.json`; shared definitions in `common.schema.json`) and the complete valid sample set in `ai-qa/examples/manual-sample/`.

## `meta` (every JSON file)
Copy `meta` verbatim from `ai-qa-out/issue/issue-context.json` (issue number, run id, commit SHA, module, environment, schema version). The pipeline re-stamps it; an incorrect `meta` must still never be invented.

## Files
| Stage | File | Notes |
|---|---|---|
| manual | `requirements.json`, `manual-test-cases.json`, `manual-execution-results.json`, `browser-observations.json`, `locator-catalog.json`, `defects.json`, `traceability-matrix.json` (stage `manual`, `automation.status: PENDING`) | + `snapshots/*.txt`, `screenshots/*.png` |
| manual (pipeline-written) | `agent-handoff.json`, `artifact-manifest.json`, `audit/browser-audit.jsonl`, `requirement-analysis.md`, `manual-test-cases.md`, `defect-report.md` | never write these yourself |
| automation | `automation-result.json`, `traceability-matrix.json` (stage `automation`) | repository changes are exported as a patch by the pipeline |
| review | `review-result.json` | |

## IDs
`REQ-<MODULE>-001`, `AC-<MODULE>-001-1`, `MTC-<MODULE>-001`, `OBS-001`, `LOC-001`, `DEF-001` (e.g. `REQ-LOGIN-001`, `MTC-CUSTOMERS-003`; `<MODULE>` is upper-case letters/digits).

## Rules the validator enforces
- Every requirement has ≥1 test case (or `clarificationRequired`). Every test case has exactly one execution record.
- `PASS`/`FAIL` need: ≥1 observation (same test case) that cites a **real audit sequence** with the **same tool**, ≥1 observation of visible state, `startedAt`/`finishedAt`, step actuals. `PASS` has only PASS steps. `FAIL` has a failing step and ≥1 defect. `BLOCKED` has `blockedReason`. `NOT_EXECUTED` has no evidence.
- Summary counts match; the traceability matrix has exactly the requirement×test-case pairs, with the same status/defects as the executions.
- Optional test-case fields: `operation` (`read`/`create`/`update`/`delete`) and `coverage` (`documented`/`additional`). An `operation` the issue did not authorise (`authorizedOperations` in `issue-context.json`, default `["read"]`) is an error. Every executed (`PASS`/`FAIL`) case with operation `create`/`update`/`delete` needs `cleanup: { status: DONE|NOT_REQUIRED|NOT_SUPPORTED|FAILED, note? }` on its execution; `FAILED` is reported in the issue comment.
- Locators are verified by a visible-state observation. Defects link only to FAIL cases.
- No password/token/cookie/auth header/email/phone anywhere; no `.zip`, `.webm`, `.har`, storage-state files; screenshots are PNG ≤ 2 MB.
- Automation: every manual case has a coverage decision; `COVERED/PARTIAL/NEW` name a real feature file, an existing scenario name and tags; `executionTags` ⊆ coverage tags; `NO_CHANGES_EXISTING_COVERAGE` lists no changed files.

## Sensitive data in artifacts (mandatory — the pipeline enforces it)
Every artifact is scanned **with the real secret values** before upload. You do not have those values and cannot self-check for them, so be conservative. A leak never reaches the automation agent: the stage fails and the file is quarantined.

**Approved symbolic references — the only way to name a credential or a personal test input:** `QA_ADMIN_EMAIL`, `QA_ADMIN_PASSWORD`, `QA_RIDER_PHONE`, `QA_DRIVER_PHONE`. Write the **name** (test data `kind: "secret-reference"`, `secretName`), type it through the browser tool by name, and never try to learn, echo or guess the value. The browser layer substitutes the real value at run time and shows you `<secret>NAME</secret>`; keeping that placeholder when you quote a response is fine.

| Where | Do | Never |
|---|---|---|
| `requirements.json` | Describe behaviour: "a registered admin e-mail", "an unregistered phone number". Paraphrase issue text that contains addresses or numbers. | Copy an e-mail address, phone number, token or password from the issue, a reference document or the page. |
| `manual-test-cases.json` test data | Credentials: `secret-reference` + `secretName`. Negative data: `generated-synthetic`, described as a pattern, with e-mails only on the reserved domain `example.invalid` (for example `unregistered-<random>@example.invalid`) and **no phone numbers at all** (use `QA_RIDER_PHONE` / `QA_DRIVER_PHONE` or "an unregistered phone number"). | Literal real or realistic addresses (`someone@company.com`), phone numbers, passwords. |
| steps, `expected`, `actual`, `actualResult`, defects, observation `summary` | Quote UI labels and error/alert wording; describe data generally: "the profile shows the signed-in admin's e-mail address and name". | Reproduce what the page displays about people: names, e-mails, phone numbers, table rows, ride/user records, tokens in URLs. |
| `snapshots/*.txt` | A short excerpt of the controls that matter. | Rows of data, account details, anything personal. |
| anywhere | IDs (`REQ-…`, `MTC-…`, `OBS-…`, `DEF-…`), ISO timestamps, issue/run numbers, `auditSeq`, URLs reduced to origin + path. | URLs with query strings or fragments. |

If a **correction request** is ever handed to you it lists file, JSON path and category only. Replace the content at exactly those paths with a symbolic reference or a general description. Do not touch any other field, any status, timestamp, ID, audit reference or evidence reference, and never turn a `FAIL` into a `PASS`.

## Validate
```
node ai-qa/scripts/validate-artifacts.js --stage manual     --no-run-context
node ai-qa/scripts/validate-artifacts.js --stage automation --no-run-context
node ai-qa/scripts/validate-artifacts.js --stage review     --no-run-context
```
Fix every `ERROR` line, then re-run (maximum three rounds).
