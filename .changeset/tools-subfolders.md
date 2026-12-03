---
"api": patch
---

- Group four clusters of `apps/api/src/tools/` into folders behind one root entry file each: `chat-read/`, `search-conversations/`, `machine-files/`, and `ssh/`. Files outside a folder import only its entry (`tools/chat-read.ts`, and so on). `pnpm lint:boundaries` now also rejects a `tools/X.ts` file that enters a folder other than `tools/X/`, and a subfolder that enters another one, apart from a shrink-only allowlist of the four existing folders.
