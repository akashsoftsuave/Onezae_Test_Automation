---
name: ai-qa-review
description: Independent review procedure for AI QA output — how to audit evidence, traceability, automation quality and security, how to separate application defects from automation defects, and how to write review-result.json. Use inside the AI QA workflow's review stage.
---

# AI QA — independent review

Complements `strict-automation-review` (which defines the code standards) with the checks that only matter for AI-produced QA work.

## Procedure
1. **Integrity first.** `node ai-qa/scripts/validate-artifacts.js --stage manual --no-run-context`; compare `ai-qa-out/manual/artifact-manifest.json` hashes with the files; confirm `audit/browser-audit.jsonl` exists. A broken chain ⇒ `BLOCKED`.
2. **Requirement coverage.** Each requirement → test case → execution → automation decision. Any requirement without a test case that is not `clarificationRequired` is a coverage gap.
3. **Evidence.** Spot-check at least every FAIL and every second PASS: the cited observations must exist, tools must match the audit entries, and the `actualResult` must be plausible for the cited observation summaries/snapshots. Unsupported PASS = `ARTIFACT` finding, HIGH.
4. **Automation quality** (only for code in the patch or the changed files; apply `strict-automation-review` literally): constructor-only locators, delegation-only steps, Gherkin standards, reuse vs duplication, existing hooks/auth/test-data patterns, assertions not weakened, no hard sleeps/`force`/`networkidle`.
5. **Duplicates.** A new scenario that restates an existing one is a finding. `NO_CHANGES_EXISTING_COVERAGE` is correct when the mapping is accurate — verify the cited scenario really asserts the behaviour.
6. **Execution results.** For each failure in `execution-summary.json` decide whether the classification is justified. A failing assertion that mirrors a manual FAIL is a genuine application defect: record it with `kind: APPLICATION_DEFECT` — it is **not** an automation-quality failure and cannot by itself justify `CHANGES_REQUIRED`.
7. **Security.** No secrets/PII in artifacts or code, no forbidden file types, patch confined to `features/ pages/ step_definitions/ utils/`.

## `review-result.json`
`status`: `APPROVED` | `CHANGES_REQUIRED` | `BLOCKED`. `checks[]` must include `REQUIREMENT_COVERAGE`, `MANUAL_EXECUTION_EVIDENCE`, `TRACEABILITY`, `SKILL_COMPLIANCE`, `SECURITY_COMPLIANCE`, `ARTIFACT_INTEGRITY` (add `PAGE_OBJECT_QUALITY`, `STEP_DEFINITION_QUALITY`, `BDD_CORRECTNESS`, `DUPLICATE_TESTS`, `ASSERTION_QUALITY` when code changed; otherwise `NOT_APPLICABLE` with the reason). `findings[]`: severity (`BLOCKER|HIGH|MEDIUM|LOW`), `kind`, `file`, optional `line`, `issue`, `impact`, `fix`, `preExisting`. `requirementCoverage[]` covers every requirement. List acknowledged application defects in `applicationDefectsAcknowledged`.

Rules: `APPROVED` ⇒ no FAIL check and no new BLOCKER/HIGH finding. `CHANGES_REQUIRED` ⇒ at least one new finding that is not an application defect. Be candid, specific and brief; never invent results.
