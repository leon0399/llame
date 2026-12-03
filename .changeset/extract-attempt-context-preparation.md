---
---

- Move attempt-context preparation (the prompt, tool catalog, history rebuild, and prompt receipt write) out of `RunExecutionService` into `AttemptContextPreparation` (`apps/api/src/runs/execution/`). Eight methods move unchanged, together with the tool prompt renderer and web-search template collection built for them; `RunExecutionService` no longer injects the system prompts, personalization, knowledge candidate, or MCP runtime services. The `resolveInstanceTimezone` warning now logs under the new class name.
