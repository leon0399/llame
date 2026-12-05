---
type: Reference
title: Antigravity CLI
description: Google's terminal agent exposes tool results, child identities, and usage in a headless event stream.
tags: [coding-agents, peer-execution, observability]
status: stable
sources:
  - id: headless
    resource: https://antigravity.google/docs/cli/headless/
---

# Antigravity CLI

`agy -p` executes a prompt without a terminal UI. In `stream-json` mode it emits `init`, `step_update`, and `result`. Tool steps can carry the arguments, output, or typed error. Subagent steps name the child, its role, conversation, and workspaces. The final result separates status from response text and reports token usage.[^headless]

A peer adapter could distinguish an unsuccessful command from an agent's later claim of success without parsing its prose. It could also charge child work to the parent rather than mistaking a short parent transcript for cheap execution. An adapter would still need to verify which child costs the totals include. The example stream is not a durability guarantee.[^headless]

The [index study](../tool-harness/2026-12-05-coding-agent-index.md) covers Neon in Antigravity CLI, not Gemini CLI or the Antigravity IDE. The public CLI contract does not establish whether the evaluator's tasks used subagents. We did not run the CLI.

[^headless]: [Google, Antigravity CLI headless output and subagent events](https://antigravity.google/docs/cli/headless/).
