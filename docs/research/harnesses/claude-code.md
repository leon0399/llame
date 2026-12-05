---
type: Reference
title: Claude Code
description: Claude searches, edits, and verifies changes in a tool loop that can revise the patch after a failed check.
tags: [coding-agents, verification]
status: stable
sources:
  - id: loop
    resource: https://code.claude.com/docs/en/how-claude-code-works
---

# Claude Code

Anthropic describes three activities rather than a fixed plan: gather context, act, and verify. A code question can stop after search. For a failing test, Claude can run the test, use its error to locate the source, make an edit, and rerun the test. The next decision sees the actual output. Code intelligence plugins can add post-edit diagnostics and reference lookup.[^loop]

The useful comparison for Stead is whether the next action can correct the _specific_ failure. A nonzero exit code says a patch failed. A diagnostic with a file, line, and assertion can tell the model where to look without another broad search. Test that difference before adding another reviewer.

The [index study](../tool-harness/2026-12-05-coding-agent-index.md) distinguishes Fable's repository-editing result from Opus's cost and compares effort levels within Fable. We read the tool contract. We have no trace showing which checks a winning attempt ran.

[^loop]: [Anthropic, the Claude Code agentic loop and built-in tools](https://code.claude.com/docs/en/how-claude-code-works).
