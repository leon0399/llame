---
type: Reference
title: Claude Code
description: Claude searches, edits, and verifies changes in a tool loop that can revise the patch after a failed check.
tags: [coding-agents, verification]
status: stable
resource: https://github.com/anthropics/claude-code/tree/8e60c4cac989c0e0cc6d2c49407a5c67f5a4a8e6
observed:
  date: "2026-12-05"
  revision: "8e60c4cac989c0e0cc6d2c49407a5c67f5a4a8e6"
sources:
  - id: loop
    resource: https://code.claude.com/docs/en/how-claude-code-works
  - id: tag
    resource: "https://github.com/anthropics/claude-code/blob/8e60c4cac989c0e0cc6d2c49407a5c67f5a4a8e6/CHANGELOG.md#L3-L14"
    title: "Tested release and hook changes"
  - id: context
    resource: "https://github.com/anthropics/claude-code/blob/15465719b28a46abe60949848124e1455292cdc3/mods/agents-md/hooks/register.ts#L90-L131"
    title: "Fallback ancestor walk and unseen-file filter"
  - id: spawn
    resource: "https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L665-L684"
    title: "Explicit continuation or resume before spawn"
  - id: auth
    resource: "https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/query.py#L631-L693"
    title: "Tool identity and typed permission responses"
  - id: finish
    resource: "https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/query.py#L931-L1006"
    title: "Delegated tasks and session-state transitions"
---

# Claude Code

Anthropic describes three activities rather than a fixed plan: gather context, act, and verify. A code question can stop after search. For a failing test, Claude can run the test, use its error to locate the source, make an edit, and rerun the test. The next decision sees the actual output. Code intelligence plugins can add post-edit diagnostics and reference lookup.[^loop]

The useful comparison for Stead is whether the next action can correct the _specific_ failure. A nonzero exit code says a patch failed. A diagnostic with a file, line, and assertion can tell the model where to look without another broad search. Test that difference before adding another reviewer.

The [index study](../tool-harness/2026-12-05-coding-agent-index.md) distinguishes Fable's repository-editing result from Opus's cost and compares effort levels within Fable. We read the tool contract. We have no trace showing which checks a winning attempt ran.

## What the public code establishes

The benchmark's Fable row used 2.1.291. The tagged changelog records two fixes that matter to an embedding host: losing pending permission answers in cloud sessions and dropping the last messages on quit. The preceding entry distinguishes server-executed advisor calls from ordinary tool use and gives permission hooks the calling agent's ID. This is release evidence, not proof either fix affected the score.[^tag]

The public Claude Code tree contains executable mods. One example is more specific than the generic advice to load repository instructions. In fallback mode the `agents-md` mod checks both the instruction files already handed to it and a filesystem ancestor walk for a project `CLAUDE.md`. It adds only unseen `AGENTS.md` files. If the Claude-file walk fails, it suppresses the fallback rather than inferring that the file is absent. This is the mod's behavior, not an assertion that the evaluator enabled it.[^context]

## The SDK controls a process, not the model loop

The Python transport constructs a CLI invocation. Its resume selection acts before spawn. A host resuming a particular owner's work needs the intended peer session identifier, not the last session in a directory.[^spawn] When the CLI requests tool permission, the SDK gives the callback the tool input, tool-use ID, agent ID when supplied, and decision context. An allow may return changed input. A deny can request interruption.[^auth] For a Stead adapter, a decision on the original arguments must not silently authorize different arguments.

A result frame does not always mean the CLI can close stdin. A delegated agent may finish, wake the parent and need another hook response. The SDK tracks task starts and terminal notifications. It also consumes session-state changes because an empty task set alone misses a wake-up between turns. Conversely a background shell can live indefinitely and must not keep this particular wait open.[^finish]

## What to test in Stead

Exercise a child finishing just before the parent's result, and a dev server still running after the parent finishes. A host that equates the first result with completion loses the follow-up in the first case. A host that waits for every subprocess hangs in the second. These are source-derived adapter cases, not measurements of Fable's editing quality. We inspected release, mod and SDK code without starting a Claude session.

The [versioned vendor excerpts](../tool-harness/2026-12-05-coding-agent-vendor-evidence.json) preserve the passages cited here under `loop`. The `observed.revision` identifies the checkout, not those pages.

[^loop]: [Anthropic, the Claude Code agentic loop and built-in tools](https://code.claude.com/docs/en/how-claude-code-works).

[^tag]: [Tested release and hook changes](https://github.com/anthropics/claude-code/blob/8e60c4cac989c0e0cc6d2c49407a5c67f5a4a8e6/CHANGELOG.md#L3-L14).

[^context]: [Fallback ancestor walk and unseen-file filter](https://github.com/anthropics/claude-code/blob/15465719b28a46abe60949848124e1455292cdc3/mods/agents-md/hooks/register.ts#L90-L131).

[^spawn]: [Explicit continuation or resume before spawn](https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L665-L684).

[^auth]: [Tool identity and typed permission responses](https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/query.py#L631-L693).

[^finish]: [Delegated tasks and session-state transitions](https://github.com/anthropics/claude-agent-sdk-python/blob/6a1d71ee3c28fb5d01bd4a8fe5e6fdcf41ba4981/src/claude_agent_sdk/_internal/query.py#L931-L1006).
