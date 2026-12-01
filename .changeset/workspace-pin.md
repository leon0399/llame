---
"api": minor
"web": minor
"machine": minor
"@workspace/machine-protocol": minor
---

- Owners can pin or unpin a Chat's current Workspace in Session details. The
  pin lives in the Chat Workspace, is inherited by every Run attempt, blocks model Workspace transitions, and rejects
  Machine edits, writes, or Bash working directories outside the pinned root.
  An unavailable pin stays restrictive until the owner removes it from an idle
  Chat.
- The pin checks Bash working directories without inspecting command text or
  confining the Machine process. Bash keeps the Machine user's native authority.
  Reads, Knowledge operations, and MCP calls keep their existing permissions.
- Machine metadata now carries the canonical destination needed to verify new
  mutation targets through missing path components and symbolic links.
