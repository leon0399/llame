---
---

- Move the best-effort work after a committed assistant turn (activity touch, inline reindex, turn telemetry, titling) out of `RunExecutionService` into `PostTurnWork` (`apps/api/src/runs/execution/`). Four methods and the title-input helper move unchanged; `RunExecutionService` no longer injects the title, search index, reindex dispatch, or embed dispatch services. These logs now carry the `PostTurnWork` logger name.
- Move the Run-ending transaction (terminal status, events, and reply in one commit, the queue promotion dispatch, and the quota-recovered event) into `RunSettlement`. Eleven methods and the `FinishRunInput` and `FinishRunResult` types move unchanged; `retryAbortedTransaction` moves to its own module because the service still uses it. `RunExecutionService.settleTerminalRun` stays the worker-facing entry. These logs now carry the `RunSettlement` logger name.
