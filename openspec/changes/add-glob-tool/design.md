# Design

## Context

The [proposal](proposal.md) owns the scope decision. `grep` has two scan paths: Machine content search over `FileService.SearchFiles`, and TypeScript search for sources that the daemon does not own. `glob` needs only the Machine path on this release. The [internal SDK ADR](../../../docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md) keeps tool registration out of core execution.

## Goals / Non-Goals

Keep name traversal a local operation on the Machine. Keep scope permission checks, candidate disclosure, result layout, and model calls in the API. Do not copy the walk policy into the API or widen the public or internal SDK exports by default.

## Decisions

### Register `glob` as an SDK tool

Declare its schema, admission, execution, and rendering on a `Tool`. Contribute it through `src/sdk.ts` and the built-in feature list. Reuse shared Machine resolution and derived `read` admission. Extract only the scope projection and admission helpers that both search tools use. Do not introduce a generic search-adapter extension point or a core branch on the new tool ID. Verify that core compiles without the `glob` contribution.

### SDK surface

- `glob.feature.ts` uses `defineFeature`, `contribute`, and `TOOL_POINT` from `src/sdk.ts`. `features-import-through-sdk` enforces this registration boundary.
- Machine scope resolution and connector access stay internal. A narrow Machine file-operation interface could serve future tools without exposing the connector.
- `admitDerivedCall` stays internal. It is a candidate for an SDK interface that admits derived calls without exposing the permission evaluator.
- Chat-owned artifact storage stays internal. A scoped spill interface could be SDK material, but the store and owner transaction are not.
- The rank kernel and protected-value helpers stay internal. A shared rank operation could be SDK material if it owns configuration and disclosure; raw provider access is not.
- Locator formatting, tool description loading, and result rendering stay internal. Canonical locator formatting has a clearer SDK use case than Stead-specific prompt assets or renderers.
- These are expected dependencies, not export commitments. The base-tool layer records the actual imports and leaves `src/sdk.ts` unchanged.

### Put path discovery beside, not inside, content search

Add a read-only, bounded path-match RPC to `FileService`. Reuse the walker and policy decisions in `crates/machine-grep`, beneath the content consumer. Emit regular-file or directory kind and a non-empty list of raw UTF-8 path components relative to the guarded scope. Reject empty, dot, dot-dot, NUL, or separator components. Never URL-decode components from the wire. Encode them once with the canonical Machine locator formatter and check that `read` parses the same Machine and exact path without a selector. Reject the candidate if containment or the round trip fails. The path operation never opens a candidate file for content. It can read ignore files as policy. The API turns each candidate into a canonical Machine locator and admits it via `read`. Relative candidate names are data, not selectors, absolute paths, or instructions. Reject corrupt or out-of-scope wire entries before disclosure.

Do not use a match-all `SearchFiles` call: it opens candidate contents, cannot return directory matches, and inherits content bounds. Do not recurse via repeated `ListDirectory` calls: that moves traversal and its state across RPC boundaries. Keep the existing `SearchFiles` request, terminal semantics, and tests intact.

### Keep permission roots separate from pattern selection

Use the explicit, normalized scope for admission and the daemon root guard. Bind traversal to the opened directory without following links in the path. Open descendants relative to their opened parent without following links, including when a literal prefix shortens the walk. Do not authorize an alias and then enumerate its resolved target. A pattern such as `src/**/*.ts` selects paths relative to that scope. Its literal prefix does not carry the named-root exception to the ignore policy. If the implementation uses that prefix to reduce the walk, it must apply the same walk and ignore policy on the path from the explicit scope. A denied directory match is omitted as a result. It does not add a new subtree-pruning policy; descendant matches still need their own `read` allow. Existing directory listings authorize `read` on the directory. The `glob` match check applies to this tool's disclosures and does not change what a later directory listing shows.

### Separate collection, preview, and rank

Collect and deduplicate admitted locators in canonical order, with the first scope retaining the occurrence. Bound bytes as well as entry work. Charge raw entries to traversal work and charge distinct admitted locators to the result budget. Only mark a result-bound stop when another admitted match cannot fit. Use one deadline for all scope walks and propagate cancellation. Check work and time while enumerating siblings, not just between emitted entries. If a directory cannot be sorted within the bound, do not claim that its unsorted remainder was visited. A scope stream ends with exactly one terminal outcome and its count of entries consumed, followed by a successful close. Count entries examined before filtering, including siblings already collected for sorting. Treat trailing frames, close failures, and consumption outside the range from candidate count to dispatched entry budget as invalid. The API validates the stream and deducts the work before it dispatches the next scope. A malformed response, an absent terminal response, or a traversal failure stops the active walk and later dispatch. A valid filename that cannot be represented losslessly is a non-candidate, not a malformed response. Keep already admitted entries and use path-free failure categories.

Reuse Chat-owned artifact storage and the shared rank kernel from [#1519](https://github.com/usestead/stead/issues/1519) and [#1521](https://github.com/usestead/stead/issues/1521). Use one candidate card per distinct admitted locator with its file or directory kind. Only a configured rank model and an overflowing preview trigger a rank request. Use the pattern as the query and the supplied objective as the goal. Render the inline head, remainder, and artifact from one ordered collection. Treat ranking unavailability independently from walk completeness. Check preview overflow in canonical order, including overflow caused only by text size. Apply the same preview bounds to the final order. Keep the longest fitting prefix without skipping a long entry. Use the shared rank contract for partial verdicts and unresolved ties. Apply the established protected-value scrub to every model-bound input. If protection cannot produce a safe rank request, skip ranking and report it unavailable. Operator configuration must state that ranking can send admitted names, pattern, and objective to the endpoint.

### Prior art

[OMP](https://github.com/can1357/oh-my-pi/blob/2122b1aec1bff80d7c13a56e7a12312327f66b10/packages/coding-agent/src/tools/glob.ts#L36-L100) explains why an empty timeout is not proof of absence. [OpenCode](https://github.com/anomalyco/opencode/blob/67e59247f17f44bf631a58db8896f6b590834169/packages/core/src/tool/plugin/glob.ts#L16-L43) separates the root and pattern. [Claude Code](https://code.claude.com/docs/en/agent-sdk/typescript#glob-1) exposes truncation in its SDK. Keep Stead's canonical order rather than doing an mtime sort. A configured rank model can choose what appears first without changing the match set.

## Risks / Trade-offs

- **Locator alias or disclosure:** Format and check path identity before ranking, display, or artifact storage. Do not reconstruct a name from lossy Unicode or normalize a literal backslash as a separator on POSIX. Omit a candidate when current locator spelling or protected-value rules cannot represent it safely. Cover these cases at the `read` boundary.
- **Directory width and stop behavior:** Sorted traversal can incur work before its first match. Add deterministic small-budget fixtures, a wide-directory daemon check, and cancellation coverage. Choose the code-owned time and entry defaults from that evidence without changing the contract that a bound cannot report an exhaustive result.
- **Existing `grep` behavior:** A shared walker changes a code seam, not a product contract. Run Machine grep conformance, including nested repositories, ignores, bounds, and continuation. Do not take a cleanup of the TypeScript Knowledge walker into this change.

## Migration Plan

Check the last released Machine protocol version and any reserved unreleased number before editing the schema. Regenerate bindings and the fingerprint under the Machine protocol rules. Roll out the matching installation and daemon revisions together wherever the bootstrap fingerprint requires it. Do not fall back to a shell command or an old content scan. Roll back the installation and daemon as a matching pair. Existing read and grep permission groups do not grant the new tool's scope permission.

## Revision history

- **v5:** Recorded the SDK imports and kept exports unchanged. Split the implementation into daemon, base tool, and ranking layers.

- **v4:** Specified terminal validation and no-follow descent. Distinguished sibling enumeration from canonical visits after a failure.

- **v3:** Bound scope identity, distinguished wire failures from non-candidates, and defined the budget charge point and preview prefix.

- **v2:** Defined terminal outcomes, shared work accounting, lossless locator identity, and rank-request protection. Added failure and text-overflow scenarios.
- **v1:** Initial proposal.
