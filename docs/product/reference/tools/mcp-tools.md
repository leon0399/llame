---
summary: "MCP tools appear as mcp__<server>__<tool> and every call needs its own permission group"
read_when:
  - you are about to call a tool that came from an MCP server
  - you need to know what offering an MCP tool does and does not mean
spec: mcp-tools
configured_by:
  - ../../operator/mcp-tools.md
  - ../../operator/tool-call-permissions.md
---

# MCP tools

## Purpose

MCP tools are the tools published by the operator's configured MCP servers.
They appear in the catalog under their own ids, with the schema and
descriptions the server declares.

## Arguments

Tool-defined: each MCP tool takes the arguments its own server's schema
declares. Rules that inspect individual arguments are operator policy; see
[Tool call permissions](../../operator/tool-call-permissions.md).

## Locators

None. An MCP tool takes no Stead locator; any path, query, or target it needs is
an ordinary argument.

## Result

Tool-defined: the result is whatever the server returns.

An MCP tool declares no spill shape, so a result above the 16,000-code-unit
model-facing cap spills by head: the system stores the whole rendering as an
artifact, keeps the head inline, and the cap notice names the artifact, its
line count, and the line to continue from. The model reads the rest with
`read("artifact://mcp__<server>__<tool>-<n>:<line>-")`. A rendering above the
operator-configured artifact bound, a failed write, or a Run that cannot read
artifacts returns the cut inline JSON, with `[full result not stored]` when a
write was attempted. See [artifact](../locators/artifact.md),
[model output](model-output.md), and
[native files](../../operator/native-files.md#artifact-reads) for the bound.

## Behavior

Tools are named `mcp__<server>__<tool>`.

The operator offers MCP tools by server namespace or by exact id. An offered
identity is safely admitted for a Run; it does not attest to an operation's effects. Remote
annotations grant no authority. In `default` mode, each MCP call requires an
applicable permission group named for the exact tool id. A missing or rejecting
group refuses the call. The tool must also be offered. See
[tool-call permissions](../../operator/tool-call-permissions.md) for mode rules.

The worker records each MCP dispatch before invoking it. On queue redelivery a
Run with a recorded attempt fails as `outcome_unknown` without re-running its
model loop: open calls settle from durable results where present, and no
recorded operation is invoked again. MCP calls have no automatic retry. See
[Unknown outcome](../mutation-recovery.md#unknown-outcome).

A Workspace pin does not restrict MCP calls or change permission-mode rules.
`default` requires the call's permission group. `read-only` refuses MCP calls.
`bypass` skips permission-group evaluation. A tool that is not offered stays
uncallable.

## Configured by

[MCP tools](../../operator/mcp-tools.md) — the servers, which tools are offered, and
the permission group for every offered tool.
[Tool call permissions](../../operator/tool-call-permissions.md) — the rules
each call is evaluated against.
