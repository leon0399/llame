# apps/api/src/tools

Tools and the tools runtime. Tools register through the internal tool SDK
([why](../../../../docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md);
remaining work on [#1489](https://github.com/usestead/stead/issues/1489)); its
invariants are in [SPEC.md §13.10](../../../../SPEC.md#1310-tool-registration).

## Adding a tool

1. Write the tool as a `Tool` (`types.ts`): an id matching the registry's id
   grammar (`mcp__` is reserved), a classification, an input schema, and
   `execute`. Its operator-replaceable description is
   `src/prompts/tools/<id>.md`.
2. Keep its code behind one root file `tools/<x>.ts` with private helpers in
   `tools/<x>/`; `tools-root-file-enters-only-its-folder` enforces this.
3. Contribute it from a feature: `contribute(TOOL_POINT, tool)` in that
   module's `*.feature.ts`, and add a new feature to `src/features.ts`. Its
   position there is its advertised position.
4. Declare behaviour on the `Tool`, never by teaching core your id: admission
   (`admission.path`, `refuse`, `evaluate`, `resolution`), text rendering,
   placement, interrupt fate, settlement grace, unknown-outcome handling.
   Add a field only when core branches on a specific tool; name it for the
   behaviour. A `Tool` field that might become public API states its purpose
   and an analysis of its impact and applicability in its PR.
5. To extend another tool (a locator reader, a web adapter, a search scope),
   contribute to the point that tool exports. A point validates its
   contributions at install. Example: a module that owns a locator scheme
   contributes both halves from its own feature, as `knowledge.feature.ts`
   does for `kb://`: `contribute(LOCATOR_IDENTITY_POINT, KNOWLEDGE_LOCATOR_IDENTITY)`
   (`locators/locator-identity.ts`, the grammar module) and
   `contribute(LOCATOR_READER_POINT, { identity: KNOWLEDGE_LOCATOR_IDENTITY, read })`
   (`tools/locator-reader.ts`), with `dependsOn: ['tools']`. Install refuses a reader
   whose identity nobody contributed. `web/web.feature.ts` does the same for
   `http(s)://` and contributes the built-in adapters to `WEB_ADAPTER_POINT`
   (`web/adapters/point.ts`). Read a point at call time, never at module load.

## Rules

- Core (`runs/`, `runner.ts`, `registry.ts`, `runner/admitted-tool-execution.ts`,
  `turn-tool-catalog.ts`, `permissions/`) never imports a specific tool.
  `core-imports-no-tool` fails the import; `KNOWN_CORE_TOOL_EDGES` in
  `.dependency-cruiser.cjs` only shrinks. Move a shared type to the module
  that owns its concept, or add a `Tool` field.
- `features/` imports nothing specific (`features-import-nothing-specific`).
- `src/sdk.ts` is the entry a feature imports `defineFeature`, `contribute`, and
  the points through. `src/sdk.test.ts` snapshots its export names, so a change
  to the surface is a reviewed diff. `pnpm lint:boundaries` enforces two rules from
  `.dependency-cruiser.cjs`, both derived from `sdk.ts`'s own `from` lines.
  `sdk-sources-reach-no-infrastructure` fails an import of `src/db/`, Nest, or
  Drizzle by a module `sdk.ts` re-exports from (own imports only); it has three
  commented exceptions on `tools/types.ts`, removed by L1, and no other may be
  added. `features-import-through-sdk` fails any `*.feature.ts` import of an SDK
  value name from its defining module: features import through `sdk.ts`.
  `src/testing/sdk-fixture.feature.ts` imports only `sdk.ts`; keep it so.
- The runner admits a call through `admitCall` (`permissions/admit-call.ts`),
  never its own sequence. A call on another tool's authority goes through
  `admitDerivedCall`, never around `permissions/admit.ts`.

## Traps

- A process entry that loads the instance config or boots Nest installs
  `BUILT_IN_FEATURES` first; reading the tool point before install throws.
  `src/features-entrypoints.test.ts` checks every `package.json` script entry.
- Tests get the built-ins from the Vitest setup file
  `src/testing/install-built-in-features.ts`, in `beforeAll`, so a file's
  `vi.mock` still applies to tool code. A test that installs its own features
  calls `vi.resetModules()` and imports `features/registry` afresh, since a
  second install in one module graph is refused.
- Host capability is a mark on the exact tool object (`hostCapabilityTool`):
  a spread copy of a native tool is not a host capability.
- A new colocated `prompts/` directory needs the three registrations in
  [apps/api/AGENTS.md](../../AGENTS.md).
