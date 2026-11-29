---
"api": patch
---

- Prevent chat-list and message-eligibility queries from failing when stored message JSON contains NUL escapes or invalid Unicode surrogate pairs. Preserve stored messages without a migration.
