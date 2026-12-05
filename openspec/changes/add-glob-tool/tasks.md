# Tasks

## Delivery graph

- `add-glob-tool/proposal` from `master`: record decisions, contract, and proof. Estimate: 230 authored lines. Exit: strict change validation, formatting, and proposal review and approval. Refs #1510.
- `add-glob-tool/implementation` from `add-glob-tool/proposal`: deliver the name-only Machine operation and its SDK tool, permissions, artifact, ranking, and docs as one cutover. Estimate: 1,600–2,200 authored lines. Report generated protocol churn separately. Exit: focused daemon, protocol, API, and ranking checks, then current-head CI and review. Closes #1510.
- `add-glob-tool/finalize` from the implementation top: sync the capability and archive the complete change. Estimate: 300–500 authored added-plus-deleted lines after rename detection. Exit: strict spec and repository validation. No issue closure here.

The proposal can merge alone. The daemon RPC and its API consumer ship together to avoid a standalone protocol cutover. There are no cutover sub-issues or parallel branches. Use `$gh-stack` for branch transitions. Start implementation only after proposal approval and use `$openspec-apply-change` on the implementation layer.

## 1. Machine path operation

- [ ] 1.1 Reserve or reuse the unreleased protocol version under the Machine protocol rules. Add the read-only path operation, regenerate the bindings and fingerprint, and verify a second generation leaves no diff. Verify the registration and version/fingerprint handshake with protocol tests.
- [ ] 1.2 Reuse the Machine walk policy and implement name matching without candidate content IO. Prove regular file and directory matches, hidden entries, glob grammar, literal pattern prefixes beneath ignored directories, admitted explicit roots, registered-root enforcement, symlink exclusion at the scope and in discovered paths, and unchanged `SearchFiles` conformance with real-daemon tests.
- [ ] 1.3 Add global budget and cancellation handling. Use a wide-directory daemon fixture to choose finite defaults and record the evidence. Prove that a small entry bound stops on directory enumeration, that an empty partial walk is not exhaustive, that a later scope inherits work consumed by earlier scopes with no matches, and that cancelling a call stops more work. Verify trailing frames, close failure after a terminal outcome, impossible entry counts, and unreadable subtrees cannot look complete. Test a symlink substitution between entry inspection and descent.

## 2. SDK tool cutover

- [ ] 2.1 Register `glob` through `src/sdk.ts`. Add scoped admission for literal roots and per-candidate derived `read` checks. Prove denied scopes do not dispatch, denied candidates do not reach presentation or ranking, and removing the contribution leaves core compiling. Run SDK and module boundary checks.
- [ ] 2.2 Resolve explicit and Workspace-default roots through the Machine connector. Test host and remote Machine calls against a real daemon. Test locator round trips for directories, literal wildcard names, percent escapes, colons, and backslashes. Confirm invalid or unrepresentable wire paths do not surface as a different entry.
- [ ] 2.3 Render the bounded head and Chat-owned artifact from one collection. Test the longest fitting prefix, result budget after admission, stable order, deduplication across overlapping roots, unavailable artifact storage, and independent entry and text overflow, incomplete scan state, and denial of a read from another Chat or owner. Read the stored continuation without another daemon call.
- [ ] 2.4 Add opt-in rank-model configuration and use the shared rank kernel. Test no rank request on a small result, canonical fallback on failure, full rank-request protected-value handling, and identical ranked inline and artifact order. Use a labeled filename fixture to measure the rank order against canonical order, separately from the deterministic no-leak checks.
- [ ] 2.5 Add the model tool description, reference page and index entry, operator permission and ranking guidance, and `.changeset/add-glob-tool.md`. Remove any corresponding shipped `ROADMAP.md` item. Verify Markdown, model prompt packaging, tool visibility and default-deny behavior, and run the affected API and protocol checks.

## 3. Spec sync and archive readiness

- [ ] 3.1 Enter `add-glob-tool/finalize` with `$gh-stack` before `$openspec-sync-specs` writes. Sync the delta and run `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [ ] 3.2 Verify the proposal approval and implementation head CI, expected bot reviews, and open threads from GitHub. Record the evidence once, here, as prose. Confirm no task remains unchecked before archiving.

After readiness, run `$openspec-archive-change`. Publish the finalize draft and follow the repository review and monitoring gates. Merge only with explicit permission.
