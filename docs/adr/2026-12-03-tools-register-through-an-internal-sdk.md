---
status: accepted
---

# Tools register through an internal SDK

Built-in tools, and the features that extend them, register through the same
internal SDK a later plugin would use, and core code reaches a tool only
through the `Tool` contract and the installed extension points. We chose this
so that deleting a tool and its registration leaves core compiling, and so a
public plugin API can later be a subset of what built-ins already use. The
shipped rules are in
[SPEC.md §13.10](../../SPEC.md#1310-tool-registration). The work that remains
is tracked on [#1489](https://github.com/usestead/stead/issues/1489).

## Considered options

- Static tables in the tools runtime that import every tool and every scheme
  owner. We kept a table where every entry lives in the module that owns it.
  We rejected tables as the general model because such a table imports chats,
  jobs, Knowledge, skills, and ssh, so core depends on every capability.
- A wide declaration record per feature (`defineFeature({ tools, webAdapters,
  locatorReaders, ... })`). We rejected it because `features/` would then name
  every extension family. Each tool owns its points instead.
- A service and context model like Cordis, with injection, disposal, and
  reload. We rejected it for now: points are frozen at startup, Nest already
  provides services, and per-Chat lifetimes (Workspace MCP servers) are owned
  handles, not features.

## Consequences

A point read before install throws, so every process entry installs the
built-in features before it loads configuration, and the test setup installs
them after a file's mocks apply. Install refuses duplicate ids, unknown
dependencies, and contributions a point's validator rejects. Nothing falls
back for an unregistered name. Where core needs a tool-specific behaviour, the
tool declares it as a `Tool` field named for the behaviour. That keeps core
free of tool imports but widens the contract, so a field is added only when
core branches on a specific tool.
