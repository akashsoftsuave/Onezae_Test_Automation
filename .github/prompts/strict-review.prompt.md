---
description: "Perform a strict senior-SDET architecture, stability, and maintainability code review; optionally apply safe fixes."
agent: agent
---
Read `.github/skills/strict-automation-review/SKILL.md` and `.github/copilot-instructions.md` in full.

Review the automation code relevant to my selection or current changes. Inspect dependencies and repository conventions before judging. Enforce constructor-only Page Object locators, delegation-only step definitions, BDD correctness, scenario isolation, no sleeps/error masking, and human-style evidence-based feedback.

First report BLOCKER and HIGH findings with exact file paths/lines and concrete fixes. Then apply safe fixes to code within my requested scope, preserving feature contracts, and run relevant available checks. Do not modify unrelated files, invent a test pass, or rewrite the framework. Finish with Verdict, Findings, Changes made, Validation and Residual risks. If my request says "review only", do not edit any files.
