---
"web": patch
"@workspace/ui": minor
---

- Session details: Stop all is a destructive button at the top of the Jobs
  section. Stop all and each job's own stop ask for confirmation first; a
  Shift+click stops without asking, and the dialog says so in a tip.
- A failed stop is marked on the row of the job it failed for, with the
  reason as its tooltip, in place of a notice above the section. A stop that
  arrives after the job already finished is no longer reported as a failure.
- New shared `Tip` component for an optional hint, such as a shortcut, in a
  dialog or panel body. Long text and long words wrap inside it.
