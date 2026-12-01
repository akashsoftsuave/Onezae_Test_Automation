# Review-driven correction loop

When the independent review returns `CHANGES_REQUIRED`, the workflow can correct the generated automation, re-execute it and have it
independently re-reviewed, at most **twice**. Nothing here is module-specific: the findings come from the reviewer, the fixes are made
by the existing automation correction agent, and every safety property is checked by deterministic code.

## What was reused (nothing parallel was built)

| Need | Existing piece reused |
|---|---|
| a correction agent | the `correction` stage of `ai-qa/config/limits.json` (agent `automation-generation-agent`, 30 turns, 2.5 USD, 15 min, settings `automation`) through `runClaude` |
| scoped re-execution | the execution core, now `lib/scoped-execution.js` (extracted from `run-scoped-tests.js`, which still uses it): same runner, env filtering, zero-scenario protection and patch export |
| patch safety | `verifyPatch` / `collectPatch` / the patch content gate |
| independent review | the `review` stage, unchanged: read-only, no general shell |
| publishing | `decidePublishing` (extended with gates), `planPublish`, `executePublish` |

## Flow

```
job 9  review-agent      trusted integrity verification -> independent review -> validation -> outcome (correctable?)
job 9b review-correction only when CHANGES_REQUIRED has findings a code change can fix
         for attempt 1..2:
           classify findings -> correction agent -> scope / protected-evidence / no-weakening gate -> patch security gate
           -> scoped re-execution -> trusted integrity verification -> independent re-review -> validated verdict
job 10 publish-results   decision from the FINAL validated artifacts only; the comment lists every attempt
```

### Trusted integrity (replaces the reviewer's own checking)
The reviewer has no general shell, so it could not re-hash artifacts and (correctly) reported `ARTIFACT_INTEGRITY` as unverifiable. The pipeline now verifies,
**before** every review, in `lib/integrity.js`: the run identity, the manual manifest and every file hash, every manual artifact against its schema, the automation
artifacts against the real checkout, the automation patch against the patch gate, the execution summary and evidence, and that **the code in the checkout equals the
executed `final.patch`** (byte for byte). The result (`integrity-verification.json`, schema-validated) is given to the reviewer (`ai-qa-out/integrity/`) and stored next to the
review. After the reviewer finishes, the pipeline sets the `ARTIFACT_INTEGRITY` check from that result; verdicts and findings are never touched. A FAIL means the reviewer is
**not started**, the stage is blocked (`INTEGRITY_FAILED`) and no PR can follow. Nothing is marked PASS without having been verified.

### Which findings go to the correction agent (`lib/review-findings.js`)
`FIXABLE`: a new `AUTOMATION_QUALITY` finding in `features/`, `pages/`, `step_definitions/` or `utils/`. Not corrected: `APPLICATION_DEFECT` (the assertion stays), `SECURITY`
(stops the loop, never retried), `PROCESS`/`ARTIFACT` or files outside the automation source (report-only), and `preExisting` ones.

### What the pipeline proves after every correction (`lib/correction-gate.js`)
* only automation source changed; no file deleted or emptied; changes outside the writable areas are reverted (`support/`, `ai-qa/`, workflows, configuration);
* manual evidence, issue context, automation result, review results and integrity results are byte-identical (restored from a backup if not);
* assertions were not removed (a changed file keeps at least as many), no scenario / tag / Then-And-But step was dropped, no skip/ignore/pending marker or swallowed failure was added;
* the cumulative patch passes the patch security gate (credential/environment/network access is rejected) **before** anything runs with QA credentials.
A rejected correction is rolled back completely. Prohibited actions (protected files, security gate) stop the loop; weakening or a failed/empty session consume an attempt.
Not provable deterministically: that a *rewritten* assertion is as strong as the old one. The independent re-review reads the code and the new execution evidence for that.

### Bounds
`maxReviewCorrectionAttempts` (2) and `maxReviewLoopBudgetUsd` (11: two correction + two review sessions at their configured stage budgets). Before every attempt the loop checks that a
correction plus a review still fit; each session keeps its own `--max-turns` / `--max-budget-usd` / timeout. Authentication, quota and rate-limit failures are never retried.

### Final publishing
The decision requires, besides every existing gate: `integrity` (trusted verification PASS, same run), `identity` (**executed**, **reviewed** and **published** patch have one sha256;
`patch-identity.json`, the reviewed hash in `integrity-verification.json`, `final.patch`) and, when the loop ran, `correction` (summary valid, same run, `APPROVED`, three hashes equal to the final patch).
`planPublish` re-hashes the file it is about to commit against the decision. Only meaningful automation source creates a draft PR; it targets the branch the run was dispatched on
(`poc/ai-qa-clean-framework` for POC runs). Report-only PRs never happen; verified existing coverage stays `COMMENT_ONLY`.

## Reports and evidence
`ai-qa-out/review-loop/review-loop-summary.json` (schema `review-loop-summary`) records every attempt: findings, eligible ids, corrected files, patch hash, re-execution result, integrity,
remaining findings, verdict, cost, notes and the final outcome. `attempt-0/` preserves the original review, execution evidence and patch; `attempt-N/` holds that attempt's findings request,
re-execution evidence and review. The issue comment shows the loop, the unresolved findings and a **Delivery** section; the job summary distinguishes *jobs completed* from *automation delivered*.

## Deployment
1. Commit and push the branch (nothing is committed automatically). The workflow file with job `review-correction` must be the one that runs: dispatch on the POC branch.
2. `gh workflow run ai-qa-workflow.yml --ref poc/ai-qa-clean-framework -f issue_number=<N>`
3. No new secret or variable. The loop job reuses `QA_ADMIN_*`, `QA_BASE_URL` (re-execution only) and the Claude authentication variables.
4. Expect job `9b` to appear only when the first review asks for fixable changes. Read the **Review-driven correction** and **Delivery** sections of the issue comment.

## Limitations
* Verified locally with a scripted agent only; model behaviour and the GitHub Actions routing are `CI_VERIFIED` only after a real run completes correction, re-execution, independent approval and a draft PR.
* The no-weakening gate is structural (assertion counts, markers, scenario/step/tag preservation).
* A correction that renames a scenario fails the automation-artifact integrity check (the coverage map names scenarios): the loop stops with `INTEGRITY_FAILED`.
* The job runs the correction and review sessions in the same job as the QA credentials. They are separate processes with a scrubbed environment, the orchestrator is started WITHOUT the credentials in its environment (stdin hand-over) and raw evidence is sanitised before every session; see the credential-isolation section of `SECURITY.md` for the layers and the residual risk.
