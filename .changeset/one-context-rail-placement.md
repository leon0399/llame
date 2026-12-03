---
"api": patch
---

- A context item staged during a Run now takes the same rail position as one written to a stored message: after items of the same producer, and before items whose producer this revision does not know. Before, a staged item went before items of the same producer and after unknown ones. Stored history is not reordered.
