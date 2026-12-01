# Task: independent review stage

You are the review-agent. Follow your agent definition and the skills ai-qa-review, ai-qa-artifacts and strict-automation-review.
Review everything under ai-qa-out/ (issue/, manual/, automation/, execution/) and the repository diff (git diff / git status).
Write ai-qa-out/review/review-result.json and validate with: node ai-qa/scripts/validate-artifacts.js --stage review --no-run-context
A genuine application defect with an intact assertion is not an automation-quality failure.

Trusted integrity: you are read-only and have no general shell, and you do not need one. The pipeline has ALREADY verified artifact integrity deterministically (schemas, manifest hashes, patch gate, execution evidence, and that the checked-out code equals the executed final.patch). Read ai-qa-out/integrity/integrity-verification.json and set the ARTIFACT_INTEGRITY check to exactly its `overall` result; never mark it FAIL because you could not run a command, and never raise a finding about it unless that file itself reports a failed check. Its `stageFacts` state the authoritative result: statements in generation-stage artifacts (automation notes written before any execution) describe the state at generation time, and execution/execution-summary.json is the final test result. Do not raise findings about that difference.

## Final answer (structured output)
Return ONLY the structured object requested by the harness:
- status: READY (everything requested is complete and validated), PARTIAL (some cases blocked/not executed or validator warnings remain) or BLOCKED (you could not produce usable artifacts)
- summary: 2-5 factual sentences (what was done, counts, notable findings). No secrets, no personal data.
- outputs: relative paths (inside your stage directory) of the artifacts you produced
- openQuestions: CLARIFICATION REQUIRED items
- blockers: anything that prevented work
- nextStepInstructions: hints for the next agent (optional)
