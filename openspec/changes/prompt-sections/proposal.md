# Proposal

## Why

An operator template can reference `webSearch` because `prompt-loader.ts` and `AttemptContextPreparation` import the web search tool directly. This is the last `web_search` import in Run code, and it stays in `KNOWN_CORE_TOOL_EDGES` in `.dependency-cruiser.cjs`. The [tool SDK ADR](../../../docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md) and [SPEC.md section 13.10](../../../SPEC.md#1310-tool-registration) say that core code reaches a tool only through the installed extension points. Prompt guidance for a tool has no such point yet.

The cleanup also fixes a behavior. Today `webSearch` is in the render context whenever engines are configured, even when `web_search` is fully denied or not admitted for the turn. The model then reads an engine catalog for a tool it cannot call.

## What Changes

[Leo decided on 2026-12-03](https://github.com/usestead/stead/issues/1489) that guidance travels with the tool contribution. This change implements that decision and does not reopen it.

- Add an extension point, `PROMPT_SECTION_POINT`, owned by the `prompts` module. A feature contributes a prompt section: `{ key, eligibleWhen?: toolId, itemFields, data(context) }`.
- A section renders only while the tool named by `eligibleWhen` is admitted for the attempt. A section without `eligibleWhen` renders when its `data` exists.
- Boot validation treats the keys and item fields that installed features contribute as known. An unknown key still fails startup.
- Operator system-prompt templates and tool-description overrides can reference contributed keys.
- `web_search` is the first contributor. It supplies `webSearch` and `webSearch.engines` with the same eight item fields. `prompt-loader.ts` loses its `webSearch` code. The `runs/execution/attempt-context-preparation.service.ts -> tools/web-search.ts` edge leaves `KNOWN_CORE_TOOL_EDGES`.

### Observable change

**Decision D1 (Leo, 2026-12-03): accept the behavior change.** An operator template region that uses `{{#if webSearch}}` or `{{#each webSearch.engines}}` renders only while `web_search` is admitted. The region now renders empty in each of these cases:

- `tools.permissions.web_search` fully denies the tool, so it is not offered.
- Another rule leaves `web_search` out of the admitted tools of one attempt.

The system prompt text changes once for each deployment in this state, so the provider prompt cache misses once. The packaged `web_search.md` description is unaffected, because it only renders for an admitted tool. A deployment that admits `web_search` renders the same bytes as before.

### Unchanged

- The known keys: `webSearch`, `webSearch.engines`, and the eight item fields `id`, `type`, `kind`, `position`, `recency`, `queryLimit`, `objective`, and `description`.
- The unknown-key startup error and the empty-render probe rule.
- The `web_search` tool contract, its offering rule, and its packaged description.

### Non-goals

- No public plugin API. The point is internal, like the other points in the SDK.
- No second contributor. `skills` and `user` stay core projections, because they do not belong to one tool.
- No scalar contributed fields. A section contributes collections only, which is all `web_search` needs.
- No `eligibleWhen` that takes several tool ids. See the Q12 analysis in the design.

## Capabilities

### New Capabilities

None. The new requirement joins `model-system-prompts`.

### Modified Capabilities

- `tool-prompt-templates`: "Templates can iterate the configured web search engines" adds the admission rule.
- `model-system-prompts`: "The current prompt projection remains explicit", "Template iteration stays bounded to declared fields", and "Owner and skill gates remain independent and absent-safe" admit contributed keys. A new requirement, "Features contribute prompt sections", defines the section and its eligibility.

`web-search` needs no delta. Its requirement "The web search description lists the configured engines" keeps its behavior.

## Impact

- [Feature issue #2121](https://github.com/usestead/stead/issues/2121), part of [#1489](https://github.com/usestead/stead/issues/1489).- Code: `apps/api/src/prompts/`, `apps/api/src/instance-config/prompt-loader.ts`, `apps/api/src/system-prompts/`, `apps/api/src/tools/web-search*`, `apps/api/src/runs/execution/attempt-context-preparation.service.ts`, and `.dependency-cruiser.cjs`.
- Docs: [tool prompt templates](../../../docs/product/operator/tool-prompts.md), [web search operator page](../../../docs/product/operator/web-search.md), [SPEC.md section 13.10](../../../SPEC.md#1310-tool-registration), and the glossary term "Prompt section".
- No database, API, wire, or auth change. No migration. Tenant isolation is not touched: a section reads resolved operator configuration, never owner data.
- Acceptance: with `webSearch` configured and `web_search` fully denied, a template region gated on `webSearch` renders empty and startup succeeds. With `web_search` admitted, the rendered system prompt and the `web_search` description match the current output byte for byte. A template that references a key that no core path or installed feature declares fails startup.

## Assumptions and evidence

- Admitted means the attempt's `admittedToolIds`, the same set that backs `{{#if tools.<id>}}`. A section and a tool predicate therefore agree within one render. Evidence: `projectToolPredicates` in `instance-config/prompt-loader.ts`.
- Built-in features are always installed, so no operator sees a key vanish from the known set. A process without the web search feature rejects `webSearch` as an unknown key. No such process ships.
- The DeepSeek Harness `guidance` precedent comes from the issue's Spec brief. This proposal did not re-read it.

## Unresolved decisions

- U1: how `PromptSectionContext` gets its configuration types without a new dependency cycle. The design recommends a type-only import, and the first implementation task verifies it with `pnpm lint:boundaries`.
