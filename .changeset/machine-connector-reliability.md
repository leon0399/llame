---
"api": patch
---

- Report an outdated Machine daemon as requiring an update, and preserve
  directory selections and media detection in Machine reads.
- Keep Machine bash jobs accessible after an SSH disconnect and avoid
  emitting background settlement wakes for foreground jobs.
- Apply live job output selectors before truncating the result and enforce
  the artifact byte limit after decoding output.
