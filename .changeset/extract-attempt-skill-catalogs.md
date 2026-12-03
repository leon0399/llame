---
---

- Move the skill-catalog resolution and the Machine Workspace skill-catalog cache out of `RunExecutionService` into `AttemptSkillCatalogs` (`apps/api/src/runs/execution/`). Three methods move unchanged and the cache moves with them; `RunExecutionService` no longer injects `SkillCatalog`. The `skill_catalog_unavailable` warning now logs under the new class name.
