# Repository management design

## Context

See [proposal.md](proposal.md) for scope and owner decisions.

The API currently lists database checkout metadata. `ExecutorGit.worktreeList` already returns paths, branches, commits, locked flags, and prunable flags in one daemon call. The daemon runs `git worktree list --porcelain -z`; it currently fails the whole result when any returned path fails its root guard. The Rust deletion method runs `git worktree remove` without force. The removal service checks Git state but does not coordinate with Run admission.

The inspected stack uses pnpm 12.9.0 and OpenSpec 1.13.1. The existing protocol is in `packages/machine-protocol/proto/stead/machine/v1/git.proto`. No dependency addition is necessary.

Prior art starts with the local [OMP](../../../../docs/research/harnesses/oh-my-pi.md) and [OpenClaw](../../../../docs/research/harnesses/openclaw.md) research. Neither establishes a checkout-deletion contract. [Jean](../../../../docs/research/harnesses/jean.md) supports multiple sessions per worktree. This supports a checkout view that lists all bound Chats rather than only the creation lease.

## Decisions

### D1: Reuse existing lifecycle guards

Removal is a thin owner-authorized Git operation. Lock the owned checkout and
its currently bound or lease Chats in one tenant transaction. Refuse removal
when those Chats have a nonterminal Run or running job. Keep these existing
row locks through Git removal and metadata cleanup so new work on the locked
Chats cannot start between the busy check and deletion.

Use the existing Git RPC and idempotency cache. Carry the recorded parent
repository separately, so deletion never resolves the target through a link.
Pin parent directories without following symlinks, remove the selected entry
with no-follow filesystem operations, and remove only its matching Git
administrative entry. Delete the checkout row only
after Git confirms success. On failure or timeout, retain the row and display
the error. Add no execution-path tables, acknowledgement protocols, physical
alias registry, durable removal state machine, or operator recovery command.
The guard covers the owner's recorded Chat and lease activity; it does not
track arbitrary external processes or filesystem aliases.

### D2: Explicit force removal retains authorization

Extend `DELETE /api/v1/checkouts/:id/worktree` with an optional `force` query parameter. Accept only the literal values `true` and `false`, default false, and reject malformed or repeated values with 422. Force removal uses `DELETE /api/v1/checkouts/:id/worktree?force=true`; no request body selects force. Carry that choice through the typed Machine protocol. The daemon uses the force choice to bypass ordinary dirty-worktree checks. It must not unlock a locked worktree or delete its branch.

Both modes verify ownership, configured Machine identity, current path authorization, and known active use. Ordinary removal reads Git state and applies dirty, unpushed, and missing-base/upstream checks. Force permits no-follow removal after authorization and the busy check. A detached HEAD with commits has no branch to retain; the confirmation must state that its commits can become unreachable.

Delete the checkout row only after confirmed filesystem removal. A missing lease remains safe-mode refusal when upstream proof is absent. Force provides an explicit route for this case without reconstructing lost lease history or changing existing migrations.

The confirmation dialog is mandatory for force removal. It names the checkout path, Machine, and latest known ref. It states that staged, unstaged, untracked, and submodule files can be discarded, and that attached branches remain. The destructive button reads `Force remove`. Cancel is the initial focus. Disable duplicate submission while pending. An ordinary removal failure never automatically sends a force request.

### D3: Metadata operations remain separate

Expose the existing `DELETE /api/v1/checkouts/:id` as `Unregister checkout`. Its dialog states that files remain. Preserve the child-worktree conflict and show the children that the owner must address first. Permit metadata-only cleanup when the Machine is offline or path inspection is denied.

Expose `Unlink from project` in the Project repository row menu as well as the detail view. It removes only the Project link and its defaults. Existing Chats retain their stored Workspace paths. Repository-wide unregister remains outside this UI change; it was not requested.

### D4: One catalog and shared detail components

Add an authenticated `/repositories` page linked from application navigation. List repositories with their Project associations and registered checkout count. Include repositories with no Project. The tree is Repository, then main checkout on a Machine, then linked worktrees. Each main checkout owns an independently expandable subtree. Reuse the same tree and checkout detail/action components inside the Project repository panel.

Each registered checkout row shows its kind, Machine, path, current ref observation, and bound Chats. The detail view lists every bound Chat, with the lease Chat identified when present. Discovered rows show only authorized daemon observations and a `Register checkout` action. They receive no database identity, lease, or removal action until explicit registration succeeds. Use the existing registration endpoint, which inspects and authorizes the target again. Use a row action menu for registered checkout unregister and worktree removal. Keep failure recovery beside the affected subtree. The layout uses existing shared components and semantic tokens from `DESIGN.md`.

The Project link inventory needs an owner-scoped repository-to-Project read. Return only the fields needed for Project links. The catalog does not walk arbitrary Machine directories or automatically adopt daemon worktree-list entries. Unregister removes owner metadata; a surviving authorized worktree can then appear as discovered after refresh. That does not undo unregister or recreate a record.

### D5: Reconcile one bounded daemon inventory per main checkout

Keep `GET /api/v1/checkouts` as the fast durable inventory. Replace the proposed per-row ref endpoint with `GET /api/v1/checkouts/:id/worktrees`, where `id` names an owned main checkout. Unknown or foreign identifiers return 404 before daemon access; a linked-worktree identifier returns 422. Resolve ownership and authorize the submitted and canonical root before a Git call. One `ExecutorGit.worktreeList` call returns the main checkout and its linked worktrees, including their branch and full commit identity. Verify that the listed main root equals the registered main root. A replaced directory must not silently select its ancestor repository.

Extend the typed daemon list result with its observation time, completeness, and entry path-state evidence. Reuse the existing Git parser. Validate and canonicalize listed paths in the daemon, without another Git subprocess or RPC per row. For an absent path, validate its spelling and deepest existing ancestor under the root guard, and retain the listed path as an absent-path observation. A denied or unclassifiable entry makes the snapshot partial. Filter it before output; do not expose its path, ref, or count. Fatal source/root failures still fail the subtree. A result that exceeds the existing 1 MiB Git output bound returns a typed inventory-limit failure and never a complete prefix.

Normalize Git's all-zero unborn HEAD to null; a disposable `git init` probe confirmed that the list emits zeros rather than an absent HEAD field. A null branch with a commit means detached HEAD. For an existing linked path, validate its Git-entry relationship to the queried main checkout through bounded filesystem metadata reads. A replaced directory with unrelated Git metadata yields unknown entry state, not the stale listed ref as a verified checkout ref. This uses the same root guard and does not add one Git inspection per row.

The API applies the current path policy to every candidate before exposing its fields, even when the daemon reused an observation. Merge only with this owner's records by Machine instance and canonical path. Return the registered main row and its registered children regardless of observation availability, plus authorized discovered entries. Filtering a candidate makes the visible result partial. Return a discriminated result with complete or partial success, `observedAt`, `expiresAt`, and entries; failures carry a typed, redacted reason. Preserve registered rows separately from observation data. Never expose raw remotes, rejected observed paths, or another owner's record or Chat identity.

A denied registered child retains only owner-catalog data: checkout/repository/parent identifiers, kind, Machine name, stored locator, and existing owner Chat associations. Set its observation to `permission_denied`; omit observed canonical locators, refs, and path-state evidence. Do not substitute the stored registration branch as a live ref. The UI clears that entry's previous observed data on policy denial. The stored locator remains visible because the existing owner-scoped catalog is metadata, not permission to inspect the path. This preserves `CheckoutsService.listCheckouts`, which reads owner rows without daemon/path admission. A denied unregistered candidate remains entirely omitted. Thus path policy can revoke live access without deleting or hiding the owner's own registration record.

A denial of the main root, including `tool_not_allowed`, clears live observations for the entire subtree: main checkout, registered children, and discovered entries. Keep only the owner's catalog metadata with the denied state. The generic last-observed fallback applies to availability failures, never authorization refusals. Discovered entries vanish on whole-subtree denial because they have no owner registration to preserve.

The reconciliation states are explicit. A matched row is registered and observed. An authorized Git entry without an owner row is discovered. A registered row absent from a complete successful inventory has `Git registration missing`; that statement does not claim that its directory is absent. A listed path that the daemon confirms absent has `Directory missing`. Locked and prunable are independent flags. On partial or failed reads, unmatched registered rows have unknown observation state, never missing state. Git registration and filesystem existence are separate evidence. A refresh never deletes records or prunes Git metadata.

Fetch a subtree on expansion, with at most two expanded-subtree requests in flight per browser view. Refresh on focus only after expiry, or on explicit refresh subject to the same bounds. Collapse stops refresh scheduling. Each caller has a five-second end-to-end deadline. Carry the remaining budget through canonicalization and listing. Set client retries to zero for these reads; an offline Machine must not trigger per-row retry chains.

The daemon owns the shared work limits across API processes. Coalesce identical in-flight listings by Machine instance, registered-root configuration generation, and canonical main path. Admit at most two distinct catalog listings concurrently per daemon; return a typed busy result instead of an unbounded queue. Reuse a successful raw inventory for five seconds and retain at most 64 snapshots with the existing byte bound per snapshot. Invalidate affected snapshots after known worktree add/remove operations and clear them on root-configuration change. The API joins owner records and reapplies path policy on every response. Registration/unregister invalidates the client's subtree query; it never requires shared tenant metadata in the daemon cache. Force removal always reads fresh deletion preconditions, never this cache.

One caller disconnect does not cancel a shared listing that still has subscribers. Cancel the underlying work when all subscribers leave or its own deadline expires. A late subscriber cannot extend that deadline. Cache hits retain the original observation time and expiry. Explicit refresh does not bypass the shared five-second reuse window. These are fixed initial bounds, not new operator configuration options.

Show the branch and abbreviated commit together and make the full commit available to copy. Show `Detached HEAD`, `No commits`, locked, and prunable states explicitly. During refresh or after an availability failure, label a previous snapshot `Last observed` with its observation time. Authorization refusal clears the affected observations instead. If no successful snapshot exists, show `Current worktrees unavailable` beside the registered rows. A partial snapshot shows `Some worktrees unavailable` without hidden-entry counts. Stored registration branches never appear as current daemon data. The tree does not trigger a detail request for each row.

## Alternatives

- O1: Extend every catalog list with daemon reads. Rejected because a slow Machine delays durable inventory and multiplies work for selectors that need only IDs.
- O2: Persist live refs to checkout rows. Rejected because a write-on-read adds contention without making the value current after the request.
- O3: Fetch one ref per visible row. Rejected after Leo's load concern: client concurrency limits do not bound aggregate daemon work. Reuse the existing worktree-list operation per main checkout, with daemon-side coalescing and bounded concurrency instead.
- O4: Add a cross-stack execution-path reservation and recovery system. Rejected by Leo on 2026-12-01 as excessive scope for worktree deletion. Reuse existing lifecycle records and Git behavior.

## Threats and trade-offs

- R1: Owner A can target owner B's checkout ID. Resolve ownership before admission or daemon access; prove 404 and zero calls.
- R2: A path can change through symlinks. Keep the target literal, pin its ancestors without following links, unlink a selected symlink, and clean only the registration recorded by its owned parent repository.
- R3: A timeout can leave deletion outcome uncertain. Retain the checkout record and display the failure; do not retry automatically.
- R4: Existing Chat records do not identify external processes or filesystem aliases. Do not describe the busy check as a universal filesystem-use guarantee.
- R5: A ref can change after inspection. Timestamp observations and recheck all deletion preconditions at mutation time.
- R6: A denied entry or stale Git registration can make a tree incomplete. Preserve registered rows, authorize each observed path, and never infer absence from a partial result.
- R7: Many views can request the same Machine. Bound concurrent daemon listings and cache size, coalesce identical work, and disable automatic client retry chains.

## Delivery and rollback

Develop in the supplied isolated worktree. Use disposable Git repositories, isolated test daemons, and test databases. Do not start or stop the production services. Do not use the live database URL or default E2E ports without proving they are unoccupied.

Ship live reads independently first, then the small force-removal API, then
management UI. The removal change needs no schema migration. Do not deploy or
modify the live installation during development. Reuse the reserved unreleased
protocol version across stack layers. Release the Hub and Machine daemon together
for protocol 12, the version this change shares with the unreleased Workspace pin
change. Old released daemons fail closed as update-required.
Rollback restores the ordinary removal
API and does not require database repair.

## Revision history

- v1 (2026-11-30): Recorded approved D1-D4, live ref reads D5, and the explicit force confirmation requirement.
- v2 (2026-11-30): Specified read-only removal receipts and fail-closed unknown outcomes after inspection of the daemon's in-memory cache. Made inspection deadline propagation explicit.
- v3 (2026-11-30): Independent review identified absent durable job paths and undefined cross-owner coordination. Defined use records, the pinned RLS function, upgrade drainage, and an explicit operator-attested recovery command. Rejected the claim that one force flag removes locked worktrees: installed `git help worktree` requires two flags. Retained locked-worktree regression coverage.
- v4 (2026-11-30): Added explicit operator recovery for lost execution-path uses so retained job records do not block removal indefinitely.
- v5 (2026-11-30): Clarified native-attempt release after executor-confirmed settlement, including terminal Runs and caller cancellation. Replaced the pre-publication statement with the proposal PR reference.
- v6 (2026-11-30): Defined symmetric, segment-aware overlap and the force query parameter. Compared path reservations with Machine-wide maintenance. Corrected the detached/unborn scenario's verb form.
- v7 (2026-11-30): Replaced per-row ref requests with the owner-approved daemon-backed subtree. Defined discovered and absent-registration states, partial-list authorization, and daemon-wide load bounds.
- v8 (2026-11-30): Review exposed bind-mount alias ambiguity in deletion coordination and unspecified denied-row fields. Added private physical-identity proof with fail-closed topology handling and distinguished retained owner metadata from denied live observations.
- v9 (2026-11-30): Added refusal for mounted targets and nested mount points in both removal modes. Made the existing protected recovery path explicit for known failures that leave partial Git state.

- v10 (2026-12-01): Leo approved replacing execution-path coordination with existing lifecycle guards and Git removal. Removed new protection tables and recovery infrastructure.
