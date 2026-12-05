# Tasks

## Delivery graph

- `add-glob-tool/proposal` from `master`: record decisions, contract, and proof. Estimate: 350 authored lines. Exit: strict change validation, formatting, and proposal approval. Refs #1510.
- `add-glob-tool/daemon` from `add-glob-tool/proposal`: deliver the name-only Machine RPC, protocol version, and bindings without advertising `glob`. Estimate: 700–950 authored lines. Report generated protocol churn separately. Exit: regeneration, protocol handshake, real-daemon tests, and unchanged `SearchFiles` conformance. Refs #1510.
- `add-glob-tool/tool` from `add-glob-tool/daemon`: ship the SDK tool, admission, bounds, canonical result order, and artifact continuation. Estimate: 650–900 authored lines. Exit: SDK and module boundary checks, permission and rendering tests, and end-to-end daemon coverage. Refs #1510.
- `add-glob-tool/ranking` from `add-glob-tool/tool`: ship opt-in objective ranking for results that exceed the inline bound. Estimate: 300–500 authored lines. Exit: protected-request, rank order, and canonical fallback tests, plus a filename-ranking evaluation. Closes #1510.
- `add-glob-tool/finalize` from `add-glob-tool/ranking`: sync the capability and archive the complete change. Estimate: 300–500 authored added-plus-deleted lines after rename detection. Exit: strict spec and repository validation. No issue closure here.

Each layer can merge after its parent. The daemon layer updates both protocol peers and preserves existing tool behavior. The base tool ships without `objective` or a rank-model setting. The ranking layer adds those without a protocol change. Use `$gh-stack` for branch transitions and `$openspec-apply-change` for each implementation layer. Start no implementation layer before proposal approval, and complete current-head CI and review on each layer.

## 1. Machine path operation

- [ ] 1.1 Reserve or reuse the unreleased protocol version under the Machine protocol rules. Add the read-only path operation, regenerate the bindings and fingerprint, and verify a second generation leaves no diff. Verify the registration and version/fingerprint handshake with protocol tests. Document the paired installation and daemon rollout and start `.changeset/add-glob-tool.md` for the protocol change.
- [ ] 1.2 Reuse the Machine walk policy and implement name matching without candidate content IO. Prove regular file and directory matches, hidden entries, glob grammar, literal pattern prefixes beneath ignored directories, admitted explicit roots, registered-root enforcement, symlink exclusion at the scope and in discovered paths, and unchanged `SearchFiles` conformance with real-daemon tests.
- [ ] 1.3 Add per-scope entry and deadline enforcement, consumption reporting, and cancellation. Use a wide-directory daemon fixture to choose finite defaults and record the evidence. Prove that a small entry bound stops on directory enumeration, that unreadable subtrees cannot look complete, and that cancelling a call stops more work. Test a symlink substitution between entry inspection and descent.

## 2. Base SDK tool

- [ ] 2.1 Register `glob.feature.ts` through `src/sdk.ts`. Add scoped admission for literal roots and per-candidate derived `read` checks. Prove denied scopes do not dispatch, denied candidates do not reach presentation, and removing the contribution leaves core compiling. Run SDK and module boundary checks. Update the SDK note with the actual base-tool imports as evidence, without adding SDK exports.
- [ ] 2.2 Resolve explicit and Workspace-default roots through the Machine connector. Enforce global budgets and validate all scope streams. Test host and remote Machine calls against a real daemon. Test locator round trips for directories, literal wildcard names, percent escapes, colons, and backslashes. Verify that empty partial walks, trailing frames, close failures, and impossible counts cannot look complete. Verify a later scope inherits work already consumed by a scope with no matches.
- [ ] 2.3 Render the bounded head and Chat-owned artifact from one collection. Test the longest fitting prefix, result budget after admission, stable order, deduplication across overlapping roots, unavailable artifact storage, and independent entry and text overflow. Prove denial of artifact reads from another Chat or owner. Read the stored continuation without another daemon call.
- [ ] 2.4 Add the model tool description, reference page and index entry, and operator permission guidance. Amend `.changeset/add-glob-tool.md`. Verify Markdown, model prompt packaging, tool visibility and default-deny behavior, and run the affected API and protocol checks.

## 3. Objective ranking

- [ ] 3.1 Add `objective`, opt-in rank-model configuration, and the shared rank kernel. Test no rank request on a small result, canonical fallback on failure, full rank-request protected-value handling, and that denied candidates never reach the rank model. Prove identical ranked inline and artifact order. Use a labeled filename fixture to measure the rank order against canonical order, separately from the deterministic no-leak checks.
- [ ] 3.2 Update the tool reference and description, operator ranking guidance, and `.changeset/add-glob-tool.md`. Remove any corresponding shipped `ROADMAP.md` item. Record actual ranking imports in the SDK note without changing SDK exports. Verify Markdown, config validation, and affected API checks.

## 4. Spec sync and archive readiness

- [ ] 4.1 Enter `add-glob-tool/finalize` with `$gh-stack` before `$openspec-sync-specs` writes. Sync the delta and run `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [ ] 4.2 Verify the proposal approval and each implementation head's CI, expected bot reviews, and open threads from GitHub. Record the evidence once, here, as prose. Confirm no task remains unchecked before archiving.

After readiness, run `$openspec-archive-change`. Publish the finalize draft and follow the repository review and monitoring gates. Merge only with explicit permission.
