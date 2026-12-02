---
"api": minor
---

- Every built-in web adapter is on with no `tools.webAdapters` setting. The setting is now `false` or an object with `disabled`, `github`, `discourse`, and `rewrites`, and the old array form fails boot.
