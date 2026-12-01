---
"api": minor
"machine": minor
---

- Add owner-authorized live worktree inventories with registered, discovered,
  missing, partial, and unavailable observations. Repository lists include
  owner Project associations.
- Bound shared daemon inventory reads, reuse snapshots for five seconds, and
  preserve registered metadata when live inspection is denied or unavailable.
- Increase the Machine protocol version to 11. Release the hub and daemon together.
