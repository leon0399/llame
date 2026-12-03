# Tasks

Track [#2121](https://github.com/usestead/stead/issues/2121), part of [#1489](https://github.com/usestead/stead/issues/1489), through [Project tracking](../../../docs/development/project-tracking.md). Keep live status in the Project.

## Delivery graph

`master <- prompt-sections/proposal <- prompt-sections/section-point <- prompt-sections/finalize`

- `prompt-sections/proposal` from `master`: planning artifacts only. Estimate: 450 to 600 authored lines. Refs #2121. Exit evidence: strict change validation, Product Markdown lint, and approval of the published revision.
- `prompt-sections/section-point` from the approved proposal: the point, the loader changes, the web search contribution, the removed Run code edge, and the docs. Estimate: 600 to 800 authored lines. Exit evidence: focused tests below, `pnpm lint:boundaries`, and passing published-head CI. Closes #2121. No cutover sub-issue.
- `prompt-sections/finalize` from `prompt-sections/section-point`: synchronize canonical specs and archive the completed change. Estimate: 250 to 350 authored lines. Exit evidence: strict all-spec and all-change validation. Refs #2121.

The proposal can merge on its own. The implementation is one layer because the point, its first contributor, and the removed edge cannot ship apart. A point with no contributor has no user, and a contributor without the loader change has no point. Use `$gh-stack` to enter each named layer before edits. Use `$openspec-apply-change` for the assigned implementation tasks after approval. Do not create an implementation branch before the proposal is approved.

## 1. Prompt section point

Start from a proof. Before any code change, record the rendered system prompt and the `web_search` description for the current engine fixtures, so task 1.3 can show equal bytes. This record is a golden file in the layer, not a checkbox.

- [ ] 1.1 Add `prompts/prompt-section.ts` with `PromptSection`, `PROMPT_SECTION_POINT`, the reserved core keys, and the install `validate`. Remove `prompts` from `LEAF_MODULES` in `.dependency-cruiser.cjs`, and confirm `features/` imports nothing from `prompts/`. Resolve proposal item U1 here: if the type import of the configuration types fails a boundary or build check, use the generic fallback in the design. Prove with unit tests that install rejects a duplicate key, a core key, a key that is not an identifier, and an empty collection. Run `pnpm lint:boundaries` and the `api` `typecheck`.
- [ ] 1.2 Change `instance-config/prompt-loader.ts` to read the point at call time. Derive the gate keys and collection fields from `contributionsTo(PROMPT_SECTION_POINT)` at each validation. Build the boot probe product from `user`, `skills`, and each contributed section. Add `resolvePromptSections` and generic section handling to the render context, with eligibility checked against `admittedToolIds`. Drop `PromptWebSearchInput`, `WEB_SEARCH_ENGINE_ITEM_FIELDS`, `PROBE_WEB_SEARCH`, and `webSearchContext` from the loader. Prove scenarios "Prompt references an unknown root key", "Prompt references a contributed key", "A template holds only a contributed section", and "Iteration references an undeclared contributed item field" with a test feature that installs its own section. Prove "A section has no eligibility tool", "Two sections use one key", and "A section uses a core key" the same way.
- [ ] 1.3 Contribute the `webSearch` section from the web search feature, with the `engines` collection and its eight item fields, and `eligibleWhen: 'web_search'`. Move the engine item types out of the loader and into the web search module. Make `AttemptContextPreparation` call `resolvePromptSections`, and delete its `tools/web-search.ts` import. Remove the `runs/execution/attempt-context-preparation.service.ts` entry from `KNOWN_CORE_TOOL_EDGES`. Prove "Web search is not admitted", "Web search is admitted", "A section renders while its tool is admitted", and "A section is absent while its tool is not admitted" with the real web search feature. Prove the system prompt and the `web_search` description have equal bytes with that recorded golden output. Prove the contributor itself renders its section when `web_search` is admitted, so a mistyped `eligibleWhen` fails a test. Prove `web_search` stays admitted in `default`, `read-only`, and `bypass`. Run the existing catalog disclosure tests unchanged. Prove "A feature is not installed" with a loader test that installs no web search feature. Run `pnpm lint:boundaries` and confirm `rg "tools/web-search" apps/api/src/runs` finds no production import.
- [ ] 1.4 Update the docs in this layer: the `webSearch` region rule in [tool prompt templates](../../../docs/product/operator/tool-prompts.md) and the [web search operator page](../../../docs/product/operator/web-search.md), the point in [SPEC.md section 13.10](../../../SPEC.md#1310-tool-registration), and the glossary term "Prompt section". Write `.changeset/prompt-sections.md` for the `api` workspace, naming the changed operator template behavior. Run `pnpm lint:markdown`, `pnpm format:check`, and `git diff --check`. Verify the operator pages say that the region is empty while `web_search` is not admitted.

Run the `api` `test`, `typecheck`, and `lint`, and `pnpm lint:dead-code`, as focused local checks. CI runs the full suites and the mutation gate on the published head.

## 2. Finalize

- [ ] 2.1 Enter `prompt-sections/finalize` with `$gh-stack` before running `$openspec-sync-specs`. Check that the canonical text of the four modified requirements and the added requirement composes with the unchanged `web-search` and `tool-prompt-templates` requirements. Run `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [ ] 2.2 Verify archive readiness from GitHub: proposal approval, implementation head CI, required bot reviews, and unresolved threads. Record the evidence in the finalize commit before archive movement.

After archive movement, publish the finalize draft with `$gh-stack`, self-review its diff, and complete the review loop. Merge only with Leo's explicit permission.
