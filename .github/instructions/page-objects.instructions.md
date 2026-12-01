---
applyTo: "**/pages/**/*.{js,ts},**/page-objects/**/*.{js,ts},**/pageObjects/**/*.{js,ts},**/components/**/*.{js,ts}"
---
# Page Object gate
- BLOCKER: locator definitions anywhere outside constructors. Initialize all page/component-specific locators in constructor fields.
- Page methods may only use existing locator fields, including `filter`/`nth`/`first` narrowing a constructor-owned collection.
- Semantic, stable locators preferred. Avoid brittle selectors and duplicated elements.
- Keep Page Object methods meaningful, small, resilient and async-safe. Steps must never receive raw locator fields.
