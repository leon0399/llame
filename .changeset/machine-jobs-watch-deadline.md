---
"api": patch
---

- The API keeps one jobs watch open per Machine for the life of its session. The watch used the 30-second budget of a single request, so it ended every 30 seconds, logged `Machine jobs watch failed ... deadline_exceeded`, and reconnected with a full job snapshot.
