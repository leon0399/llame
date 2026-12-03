---
---

- Move the best-effort work after a committed assistant turn (activity touch, inline reindex, turn telemetry, titling) out of `RunExecutionService` into `PostTurnWork` (`apps/api/src/runs/execution/`). Four methods and the title-input helper move unchanged; `RunExecutionService` no longer injects the title, search index, reindex dispatch, or embed dispatch services. These logs now carry the `PostTurnWork` logger name.
