---
---

- Move the staged-context derivation out of `RunExecutionService` into `AttemptStagedContextService` (`apps/api/src/runs/execution/`). Six methods move unchanged. The three `recency_digest_resolution_failed` error lines now log under the new class name.
