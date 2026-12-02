---
"api": minor
"web": minor
"machine": minor
"@workspace/machine-protocol": minor
---

- Owners can pin or unpin a Chat's current Workspace in Session details. The
  pin lives in the Chat Workspace, is inherited by every Run attempt, and blocks
  model Workspace transitions. Before dispatch, it checks direct Machine edit and
  write targets and Bash working directories against the pinned root. Path changes
  after those checks are not covered. An unavailable pin stays restrictive until
  verification succeeds or the owner removes it from an idle Chat.
- The pin checks Bash working directories without inspecting command text or
  confining the Machine process. Bash keeps the Machine user's native authority.
  Reads, Knowledge operations, and MCP calls keep their existing permissions.
- Machine metadata now carries the canonical destination needed to verify new
  mutation targets through missing path components and symbolic links.
