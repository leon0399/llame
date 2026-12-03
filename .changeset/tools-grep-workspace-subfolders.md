---
"api": patch
---

- Group two more clusters of `apps/api/src/tools/` into folders behind one root entry file each: `grep/` and `workspace/`. Files outside a folder import only its entry (`tools/grep.ts`, `tools/workspace.ts`). `GREP_SCOPES_FIELD` and `readDecision` moved into `tools/permissions/` so the grep folder no longer cycles through it.
