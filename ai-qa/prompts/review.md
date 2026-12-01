# Task: independent review stage

You are the review-agent. Follow your agent definition and the skills ai-qa-review, ai-qa-artifacts and strict-automation-review.
Review everything under ai-qa-out/ (issue/, manual/, automation/, execution/) and the repository diff (git diff / git status).
Write ai-qa-out/review/review-result.json and validate with: node ai-qa/scripts/validate-artifacts.js --stage review --no-run-context
A genuine application defect with an intact assertion is not an automation-quality failure.

## Final answer (structured output)
Return ONLY the structured object requested by the harness:
- status: READY (everything requested is complete and validated), PARTIAL (some cases blocked/not executed or validator warnings remain) or BLOCKED (you could not produce usable artifacts)
- summary: 2-5 factual sentences (what was done, counts, notable findings). No secrets, no personal data.
- outputs: relative paths (inside your stage directory) of the artifacts you produced
- openQuestions: CLARIFICATION REQUIRED items
- blockers: anything that prevented work
- nextStepInstructions: hints for the next agent (optional)
