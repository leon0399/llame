---
"api": major
---

- **Breaking:** the instance configuration no longer has `tools.allowed`.
  A file that sets it fails startup and names the replacement. A tool is now
  always offered unless the operator fully denies it with
  `tools.permissions.<id>: false` or a whole-tool `reject: true`, or its
  prerequisite is not configured: `web_search` needs `webSearch`,
  `knowledge_search` needs `knowledge.root`, and the native tools need
  `machines.default`. A missing prerequisite omits the tool
  instead of failing startup. Every configured `mcpServers` entry offers its
  `mcp__<server>__*` namespace for operator-sourced tools only, and an MCP id
  or namespace keyed in `tools.permissions` is offered for any source, which
  is how an operator opts in a Workspace-declared MCP server. Permission groups still decide each call. A
  tool that is not offered stays uncallable in every permission mode. In
  `bypass` mode every offered tool is callable, because bypass skips the
  permission groups. A config whose allowlist equalled its permission keys newly offers
  every tool of its five configured MCP servers that the allowlist did not
  name: `mcp__grepGitHub__*`, `mcp__deepwiki__*`, `mcp__context7__*`,
  `mcp__github__*`, and `mcp__repomix__*`. Its 12 built-in tools and 42 named
  MCP ids stay offered. Those extra
  MCP tools have no permission group, so default mode still rejects their
  calls. Delete `tools.allowed` and set `false` on any tool or MCP id that
  must stay hidden.
