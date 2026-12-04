---
"@workspace/ui": patch
"web": patch
---

- Collapsing the composer while its expand animation is still running returns
  it to its resting height instead of leaving it stuck at its maximum height.
  The auto-resize hook now measures the field's content even while a height
  animation runs.
