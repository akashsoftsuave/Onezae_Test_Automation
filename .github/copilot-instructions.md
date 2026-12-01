# Automation engineering standards — mandatory

This repository's automation work is governed by [Strict Automation Review](skills/strict-automation-review/SKILL.md). Invoke/read it for all automation reviews, refactors, test generation, and stability work.

- Step definitions ONLY delegate to Page Object, flow, client, or assertion methods. No selectors, browser/API operations, helpers, or business logic in step definitions.
- All Page Object locators are declared and initialized in their owning Page/Component Object constructor. Never instantiate `page.getBy*` or `page.locator` in action methods or steps.
- Gherkin stays business-readable, independent, and behavior-driven. Preserve existing feature rules until the owner supplies separate restrictions.
- Verify changes using existing lint, formatting and relevant tests; do not invent results.
- Review as a strict, helpful senior engineer: show actual file/line evidence, impact, concrete repair, severity and verification status.
- Prioritize reliable, minimal refactoring over unnecessary abstractions and full framework rewrites.
