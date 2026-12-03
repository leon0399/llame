---
---

- Make the API `db` module import no other module. Persisted column types (`PermissionMode`, `ChatModelSelection`, `ChatFallbackHold`, `WorkspacePin`, `JsonSchemaDocument`, `PermissionDecision`) now live beside their columns in `db/schema/`, and the recency-digest upgrade moves to `chats/recency-digest-upgrade/`. The `db:upgrade-recency-digest` command keeps its name. `pnpm lint:boundaries` enforces the rule.
