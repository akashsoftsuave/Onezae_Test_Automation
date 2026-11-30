---
applyTo: "**/steps/**/*.{js,ts},**/step-definitions/**/*.{js,ts},**/stepDefinitions/**/*.{js,ts}"
---
# Step definition gate
- A step definition is a one-purpose binding: obtain scenario-scoped objects, call and await existing page/flow/client/assertion method(s), and return.
- BLOCKER: selectors, Playwright `page` actions, `request` actions, inline business logic, loops, internal helper function definitions, hard waits, and broad exception handling.
- Add page/flow methods for missing behaviors; never hide step logic in a different step file.
- Maintain feature text binding and scenario isolation.
