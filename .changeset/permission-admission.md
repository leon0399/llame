---
"api": patch
---

- A permission rule for a locator now matches its scheme in any case, so a reject written for `artifact://x` also refuses `ARTIFACT://x`.
- A configuration file that sets `tools.allowed` now fails startup with the generic unknown-key error instead of a message naming `tools.permissions`.
