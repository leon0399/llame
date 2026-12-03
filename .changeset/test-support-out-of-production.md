---
---

- Move API test support (the scripted model client, the worker harness, the skill read stub, and the MCP test fixture) from production directories into `apps/api/src/testing/`, so the production build no longer compiles it. `pnpm lint:boundaries` now rejects a production import of `testing/`.
