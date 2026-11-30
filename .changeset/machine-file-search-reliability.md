---
"machine": patch
"api": patch
---

- Machine searches preserve matches and context across pages, including in
  long lines, enforce per-page output budgets, and report directory walk
  failures.
- Machine file edits reject oversized input and bound the size of ambiguity
  excerpts. File reads distinguish missing paths from I/O failures.
- Machine Git worktree creation preserves concurrent branch changes when
  checkout fails.
