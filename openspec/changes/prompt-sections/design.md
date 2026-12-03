# Design

## Context

`apps/api/src/instance-config/prompt-loader.ts` validates and renders the operator templates. It owns the closed projection: scalar paths, the `skills.entries` collection, and the `webSearch.engines` collection with its eight item fields. `AttemptContextPreparation` builds the `webSearch` input with `webSearchEngineItems` from `tools/web-search.ts` and hands it to both prompt kinds. That import is the last `web_search` import in Run code.

The [tool SDK ADR](../../../docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md) fixes the rules. `features/` defines generic points and imports no specific tool. The consumer of a point owns it and its contribution type. Features install once at each process entry, before configuration loads. A point read before install throws, and install freezes every point.

Today `webSearch` joins the render context whenever engines are configured, for every attempt. Admission is not checked. The [`tool-prompt-templates` spec](../../specs/tool-prompt-templates/spec.md) says `webSearch` is absent only when the configuration has no `webSearch` section.

## Goals and non-goals

- Remove the `web_search` import from Run code with a generic point, not a second special case.
- Render a contributed section only while its tool is admitted. [Decision D1](proposal.md#observable-change) accepts the resulting change for operator templates.
- Keep the known keys, the unknown-key startup error, and the empty-render probe rule.
- Do not make the point public, and do not add scalar fields, several-tool eligibility, or a second contributor.

## Decisions

### P1: The point and its shape

`prompts/prompt-section.ts` defines the point and the contribution type:

```ts
type PromptSection = {
  key: string; // root key, for example 'webSearch'
  eligibleWhen?: string; // tool id
  itemFields: Readonly<Record<string, ReadonlySet<string>>>; // collection -> item fields
  data(context: PromptSectionContext): PromptSectionData | undefined;
};
// data returns one array of items for each collection, or undefined for an absent section.

const PROMPT_SECTION_POINT = defineExtensionPoint<PromptSection>(
  "prompt-section",
  { validate },
);
```

The issue names `itemFields` for one collection. `webSearch.engines` is a collection below the root key `webSearch`, so `itemFields` maps each collection name to its field set. The full path of a collection is `<key>.<collection>`. This keeps the known paths `webSearch` and `webSearch.engines` exact and lets a later section declare several collections. The names are a shape for review, and implementation can refine them without changing the requirements.

`validate` runs at install and rejects:

- a `key` that is not a provider-safe identifier, a duplicate `key`, and a `key` that a core path uses (`model`, `context`, `user`, `skills`, `tools`). `prompts/` exports the reserved list and the loader imports it, so one list holds the core roots.
- an empty collection name, an empty field set, or a collection with a field name that is not an identifier.

An item field holds a string or `undefined`. The feature neutralizes each value before it returns it, as `webSearchEngineItems` does today. The loader wraps each value verbatim and applies the omission rule of `promptValue`: an absent field drops its `{{#if}}` clause. Moving this wrapping from the web search code to the loader keeps one escaping rule for every section.

### P2: The point is read at call time

Features install after modules load and before configuration loads. The loader currently builds `PROMPT_COLLECTION_ITEM_FIELDS` and `PROMPT_GATE_KEYS` as module constants. They cannot hold contributed keys, because a read at module load throws before install.

The loader derives both from `contributionsTo(PROMPT_SECTION_POINT)` each time it validates a template, and the renderer reads the point each time it resolves sections. No module-level constant caches a contribution. This matches the ADR consequence that test setup installs features after a file's mocks apply.

### P3: Resolve data once at boot, filter on eligibility each attempt

`resolvePromptSections(context)` in `prompts/` calls `data(context)` for each contribution once, when a worker boots. `AttemptContextPreparation` calls it in its constructor, where it now calls `webSearchEngineItems`, and gives the result to both prompt kinds. Engine items stay a function of the resolved configuration alone, so the provider prompt cache changes only when the operator edits engines. Extend-web-search design D5 set this rule, and it holds.

Each attempt then adds a section to the render context only when two conditions hold:

- its resolved data is defined and has at least one item in some collection. `webSearchContext` drops an empty engine list today, and a generic rule keeps that.
- `eligibleWhen` is absent, or `admittedToolIds` of the attempt holds it.

`admittedToolIds` is the set behind `{{#if tools.<id>}}`. A contributed gate and a tool predicate therefore agree in one render.

`PromptSectionContext` holds the resolved configuration that a section may read. Today that is `webSearch`. It follows the pattern of `ToolContext` in `tools/types.ts`, which already imports `WebSearchConfig` from `instance-config`. A new field needs a second contributor that reads it.

### P4: Boot validation

The loader admits the contributed `key` as a gate path, the `<key>.<collection>` path as a collection, and each declared field as an item field. Everything else about validation is unchanged:

- An unknown root key fails startup and names the construct.
- `each` still rejects scalars, gates, nested iteration, index variables, and hash arguments.
- A bare collection used as a value still fails.
- An undeclared item field fails.

A process that installs no feature with `webSearch` rejects a template that references it. Built-in features are always installed, so this affects no operator. The cost is real for tests: a loader test that references `webSearch` must install the web search feature first. The task list covers that.

### P5: Empty-render probes

Boot rejects a template that renders as whitespace for some gate state. The current probe is a fixed cross product of `user`, `skills`, and `webSearch`, each present or absent, so eight states. The new probe builds the product from `user`, `skills`, and each contributed section, so the number of states is 2^(2+n) for n sections. One section gives eight states, the same as today.

A probe state that sets a section builds its data from `itemFields`: one item for each collection, with every field set to a placeholder. The section needs no probe data of its own. That state also adds the section's `eligibleWhen` tool to both tool memberships that the probe tries, because a present section implies an eligible tool. The state "tool not admitted" renders the same as "section absent", which the product already contains.

With the web search section, the same templates fail and pass as before. A template made only of one `{{#if webSearch}}` region still fails boot, as a template made only of a skills region does today. Revisit the product when a fourth section exists, because 64 renders for each template starts to matter. Each render is a compiled-template call on a short string.

### P6: Prompt cache

Prompt-cache text changes in one place. For a deployment whose operator template references `webSearch` and whose attempt does not admit `web_search`, the region disappears. The first request after deploy misses the provider cache, and later requests are stable. The packaged `chat-default.md` does not reference `webSearch`, so no deployment on the packaged prompt changes. The packaged `web_search.md` only renders for an admitted tool, so it does not change either.

Admission can differ across the attempts of one Chat. This already holds for `{{#if tools.<id>}}`, so a contributed section adds no new class of instability. `web_search` has the `read_only` classification, so the implementation is expected to keep it admitted in each permission mode. A test asserts this across `default`, `read-only`, and `bypass`, and moderate confidence is the claim until it passes.

### P7: Q12 analysis of `eligibleWhen`

Per [#1489](https://github.com/usestead/stead/issues/1489), a field of the SDK that may become public states its purpose, impact, and applicability.

**Purpose.** Tie a section to the admission of one tool, so guidance for a tool that the model cannot call never reaches the model. This follows the DeepSeek Harness `guidance` precedent that the issue names.

**Impact.**

- Observable: decision D1. Operator templates and overrides that gate on a contributed key lose the region while the tool is not admitted.
- Contract: if the SDK becomes public, `eligibleWhen` becomes a plugin-facing name. The value is a tool id, and that id is already public through `{{#if tools.<id>}}`. No new identifier space opens.
- Failure mode: an id that names no registered tool makes the section never render, and nothing reports it. The design accepts this. A guard needs a registry read, which the loader avoids on purpose for tool predicates, and a typo in a built-in feature fails its own contributor test (see task 1.3). Revisit if a plugin API ships.

**Applicability.**

- It fits a section that describes one tool: engine catalogs, mode lists, and similar.
- It does not fit a section that describes a group of tools or the product as a whole. Such a section omits `eligibleWhen` and renders when its data exists. `skills` and `user` stay core projections and do not use the point.
- It takes one id. A section that needs "any of several tools" has no representation. Widening `string` to `string | ReadonlyArray<string>` stays compatible, so the design adds that only when a contributor needs it.

### P8: Why the `prompts` module owns the point

The ADR gives a point to the module that consumes it. Two modules consume sections: `instance-config/prompt-loader.ts` validates and renders system prompts, and the tool-description renderer calls the same projection. Neither is the right owner:

- `instance-config` is the configuration loader. Every capability module imports it, and a point there would make `instance-config` the home of rendering vocabulary that it only borrows.
- `prompts/` holds the template engine, the packaged templates, and the temporal anchor. The loader already imports it, so the import direction from the loader does not change. A feature that contributes a section imports one root file, `prompts/prompt-section.ts`, which is a public path under `subfolders-are-private`.

The cost is boundary configuration. `prompts` is in `LEAF_MODULES` in `.dependency-cruiser.cjs`, so it imports no other module. The point needs `features/extension-point.ts` and the configuration types. The first implementation task removes `prompts` from `LEAF_MODULES` and checks that `features/` imports nothing from `prompts/`, which it does not today. `features-import-nothing-specific` already allows leaf modules only, so the check keeps the SDK generic.

The configuration type import makes `prompts` and `instance-config` depend on each other at module level. `.dependency-cruiser.cjs` has no circular-dependency rule, and `tools` and `instance-config` already form such a pair. U1 in the proposal records this. If `pnpm lint:boundaries` or a build rejects it, fall back to a generic `PromptSection<Context>` with the context type supplied by the loader.

## Alternatives

- **A1: `{ key, data }` with no `eligibleWhen`.** Output stays byte-identical and no behavior changes. Leo chose gating on tool admission, so the field has a user. Rejected.
- **A2: Per-tool prompt guidance in the `Tool` contract.** This widens `Tool` with a field that core never branches on, against the ADR rule that a field is added only when core branches on a specific tool. Rejected.
- **A3: Leave the `webSearch` projection in the loader.** The Run code keeps its import. Rejected, because it is the stated outcome of the issue.

## Threats

The change touches no tenant data. A section reads resolved operator configuration, which holds secrets for engine keys. The existing rule holds: no item field carries a key, base URL, folder id, or model id. The loader wraps values verbatim, so the web search feature must keep neutralizing each value itself. Task 1.3 runs the existing catalog disclosure tests unchanged against the contributed data. A third-party section is out of scope, because the point is internal.

## Rollout and rollback

No migration and no stored data change. The change ships in one deploy. Rollback is a revert. The provider prompt cache misses once in each direction for the operator templates described in P6.
