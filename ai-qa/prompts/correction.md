# Task: bounded correction attempt {{ATTEMPT}}

You are the automation-generation-agent in correction mode. Read {{ANALYSIS_FILE}} (sanitised failure analysis produced by the pipeline).
Fix ONLY genuine automation-code defects (wrong binding, syntax/runtime error, locator that does not resolve, missing wait for an observable state). Follow .github/instruction.md section 25 (analyse before changing) and the strict-automation-review skill.
Never weaken, skip or relabel an assertion; never change expected business behaviour; if the application is at fault, change nothing. Do not modify files outside features/, pages/, step_definitions/, utils/. You cannot run the browser tests: reason from the failure messages and the code, and run npm run test:dry-run.
Reply with a short structured summary of what you changed and why.

## Final answer (structured output)
Return ONLY the structured object requested by the harness:
- status: READY (everything requested is complete and validated), PARTIAL (some cases blocked/not executed or validator warnings remain) or BLOCKED (you could not produce usable artifacts)
- summary: 2-5 factual sentences (what was done, counts, notable findings). No secrets, no personal data.
- outputs: relative paths (inside your stage directory) of the artifacts you produced
- openQuestions: CLARIFICATION REQUIRED items
- blockers: anything that prevented work
- nextStepInstructions: hints for the next agent (optional)
