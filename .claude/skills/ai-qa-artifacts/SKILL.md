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
`REQ-LOGIN-001`, `AC-LOGIN-001-1`, `MTC-LOGIN-001`, `OBS-001`, `LOC-001`, `DEF-001`.

## Rules the validator enforces
- Every requirement has ≥1 test case (or `clarificationRequired`). Every test case has exactly one execution record.
- `PASS`/`FAIL` need: ≥1 observation (same test case) that cites a **real audit sequence** with the **same tool**, ≥1 observation of visible state, `startedAt`/`finishedAt`, step actuals. `PASS` has only PASS steps. `FAIL` has a failing step and ≥1 defect. `BLOCKED` has `blockedReason`. `NOT_EXECUTED` has no evidence.
- Summary counts match; the traceability matrix has exactly the requirement×test-case pairs, with the same status/defects as the executions.
- Locators are verified by a visible-state observation. Defects link only to FAIL cases.
- No password/token/cookie/auth header/email/phone anywhere; no `.zip`, `.webm`, `.har`, storage-state files; screenshots are PNG ≤ 2 MB.
- Automation: every manual case has a coverage decision; `COVERED/PARTIAL/NEW` name a real feature file, an existing scenario name and tags; `executionTags` ⊆ coverage tags; `NO_CHANGES_EXISTING_COVERAGE` lists no changed files.

## Validate
```
node ai-qa/scripts/validate-artifacts.js --stage manual     --no-run-context
node ai-qa/scripts/validate-artifacts.js --stage automation --no-run-context
node ai-qa/scripts/validate-artifacts.js --stage review     --no-run-context
```
Fix every `ERROR` line, then re-run (maximum three rounds).
