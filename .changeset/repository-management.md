---
"api": minor
"machine": minor
---

- Add owner-authorized live worktree inventories with registered, discovered,
  missing, partial, and unavailable observations. Repository lists include
  owner Project associations.
- Bound shared daemon inventory reads, reuse snapshots for five seconds, and
  preserve registered metadata when live inspection is denied or unavailable.
- Increase the Machine protocol version to 12, shared with the unreleased Workspace pin change. Release the hub and daemon together.
- Add explicit force worktree removal with ownership, host-policy, and existing
  active Run/job guards. Keep ordinary checkout unregister as metadata-only.
- Unlink selected and nested symlinks without deleting their targets or other
  worktree registrations.
- Refuse ordinary removal of initialized submodules, whose clean state can
  conceal unpublished local commits. Require explicit force for that loss.
