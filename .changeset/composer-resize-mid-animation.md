---
"@workspace/ui": patch
"web": patch
---

- Collapsing the expanded composer while it is still growing returns it to its
  resting height instead of leaving it stuck at the tallest one-line size. The
  auto-resize hook now measures the field's content even while a height
  animation runs.
