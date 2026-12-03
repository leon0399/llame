---
"api": patch
---

- A registration that races another for the same email now returns 409 Conflict instead of a server error, and a search reindex that loses a write race to a concurrent rebuild of the same chat now retries instead of failing. Both checks read the Postgres error code through the wrapper Drizzle adds.
