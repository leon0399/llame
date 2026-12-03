# Internal tool SDK

How built-in tools and the features that extend them register with the API.
Built-ins use this SDK themselves; a public plugin API, if one ships, will be a
subset of it. This page describes the target shape and marks each part
`shipped` or `planned`; [SPEC.md §13.10](../../SPEC.md#1310-tool-registration)
holds the shipped invariants, and
[apps/api/src/tools/AGENTS.md](../../apps/api/src/tools/AGENTS.md) the
steps for adding a tool. Paths are relative to `apps/api/src/`.

A PR that changes the SDK updates the status table in the same diff.

## Target shape

- **Features are the plugin unit.** A feature (`defineFeature`) has an id,
  the features it depends on, and a list of contributions. Each capability
  module defines one. `src/features.ts` lists the built-ins in order; each
  process entry installs them once, before configuration loads.
- **Extension points are owned by the tool that consumes them.** `features/`
  knows no specific tool or extension family: it defines generic points,
  contributions, and the install step. The tools runtime owns the tool point;
  `read` owns locator readers, web-read owns web adapters, `web_search` owns
  search engines, grep owns scope sources, and the planned unified `search`
  owns scope adapters. Each tool exports its points from its own entry.
- **Install validates and freezes.** It rejects a duplicate feature id, an
  unknown dependency, and a contribution a point's validator refuses, then
  freezes every point. A failed install leaves nothing installed. Reading a
  point before install throws.
- **Core does not import tools.** Core is `runs/` and the tools runtime
  (`runner.ts`, `registry.ts`, `admitted-tool-execution.ts`,
  `turn-tool-catalog.ts`, `permissions/`). It reaches a tool only through the
  `Tool` contract in `tools/types.ts` and the installed points, so deleting a
  tool and its registration leaves no compile error.
- **Core asks behaviour, not identity.** Where core used to branch on a tool
  id, the tool declares a field named for the behaviour (`admission`,
  `placement`, `interruptFate`, `renderText`, ...).
- **Derived calls are admitted as the target tool.** A tool that reveals or
  reaches something on another tool's authority asks whether that call would
  be allowed (`admitDerivedCall`), through `permissions/admit.ts`. It never
  grants more than the direct call, and the decision is recorded as derived.
- **A feature can extend several tools.** Knowledge is the reference case:
  one `kb://` identity resolved to the Machine that holds `knowledge.root`
  feeds `read`, `edit`, `write`, and grep, and a `kb://` scope adapter feeds
  search.
- **Security-critical points stay strict.** A contributed locator identity
  passes the conformance properties; admission stays in `admit.ts`; nothing
  falls back for an unregistered scheme.

## Status

| Part                                                                                                                                    | Status                                              |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `features/`: points, contributions, features with dependencies, install, freeze                                                         | shipped (#2103)                                     |
| Tool point owned by the tools runtime; tool id rules validated at install                                                               | shipped (#2103)                                     |
| `Tool.renderText`, `Tool.admission` (`refuse`, `evaluate`)                                                                              | shipped (#2100, #2103)                              |
| `Tool` traits: `placement`, `interruptFate`, `settlementGraceMs`, `unknownOutcomeMessage`                                               | shipped (#2106)                                     |
| `Tool` traits: `admission.resolution`, `resolvesPathFromWorkspace`, `stopsRunOnUnknownOutcome`; host capability marked by tool identity | shipped (#2110)                                     |
| Locator identities (one per scheme) and `admitDerivedCall`                                                                              | shipped (#2104), as a static table                  |
| Web adapter definitions                                                                                                                 | shipped (#2101), as a static table                  |
| Locator identities and web adapters behind their tools' extension points                                                                | planned                                             |
| Core-import rule `core-imports-no-tool` with a shrink-only edge list                                                                    | shipped (#2103); 3 edges left                       |
| Prompt collections contributed by features (removes the `web_search` edge)                                                              | planned                                             |
| Bash settlement timers off `run-execution.service.ts` (2 edges)                                                                         | planned; changes abort settlement, needs a decision |
| One folder per tool, `tools/<x>/<x>.tool.ts`                                                                                            | planned                                             |
| Context producers through features                                                                                                      | planned                                             |
| Config sections through features                                                                                                        | planned                                             |
| Unified `search` scope adapters; `kb://` as one feature across tools                                                                    | planned (#1961, #1967)                              |
| Read structure providers (code outlines)                                                                                                | planned (#801)                                      |

## Prior art

| Harness          | Borrowed                                                                                  | Not copied                                  |
| ---------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| OMP              | Declared facts per scheme, validation at registration, rendering on the tool              | A fallback handler for unregistered schemes |
| OpenClaw         | Capability-typed registration, one declaration per feature, config schema beside its code | Points owned only by core                   |
| OpenCode         | An internal contract richer than the public one, mapped at the boundary                   |                                             |
| Eclipse, VS Code | Extension points owned by the component that consumes them                                |                                             |
| pi-mono          |                                                                                           | Hooks that fail open                        |
