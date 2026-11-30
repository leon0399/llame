# Repository management design

## Context

See [proposal.md](proposal.md) for scope and owner decisions.

The API currently lists database checkout metadata. `ExecutorGit.inspect` already returns `branch` and `head` through the daemon. The Rust deletion method runs `git worktree remove` without force. The removal service checks Git state but does not coordinate with Run admission.

The inspected stack uses pnpm 12.9.0 and OpenSpec 1.13.1. The existing protocol is in `packages/machine-protocol/proto/stead/machine/v1/git.proto`. No dependency addition is necessary.

Prior art starts with the local [OMP](../../../docs/research/harnesses/oh-my-pi.md) and [OpenClaw](../../../docs/research/harnesses/openclaw.md) research. Neither establishes a checkout-deletion contract. [Jean](../../../docs/research/harnesses/jean.md) supports multiple sessions per worktree. This supports a checkout view that lists all bound Chats rather than only the creation lease.

## Decisions

### D1: Coordinate physical removal with execution

A one-time active-Run query leaves a race between the query and `git worktree remove`. A creation lease also cannot protect a worktree: it does not represent live use.

Use durable removal reservations keyed by Machine instance identity and canonical checkout root. Two canonical paths overlap when they are equal or either is an ancestor of the other on the same Machine instance. Compare path segments, so `/app` does not overlap `/application`. Use a database transaction to serialize reservation creation with admission of overlapping Workspace roots and tool/job working directories. Compare all Workspace roots, not only the primary root. Protect use across owners that share the same filesystem path. A narrow internal existence check returns a conflict without disclosing another owner's identity or work.

Add owner-scoped `checkout_removal_operations` and `execution_path_uses` tables with enabled and forced RLS. Each use records the Machine instance, canonical path, owner, and Run, native attempt, or background job identity. Persist use before effect dispatch. Retain all roots used earlier in a Run when its Workspace changes. Record job paths at initial dispatch and foreground-to-background promotion. A lost or unknown job keeps its use until quiescence is established; terminal database status alone is insufficient.

Serialize admission and reservation updates with one transaction advisory lock per Machine instance. Under that lock, a pinned `SECURITY DEFINER` function owned by `app_rls` checks cross-owner overlapping uses and reservations. Give it a fixed search path, revoke PUBLIC execution, and grant only the application role. Derive caller identity from trusted tenant context and expose only a conflict boolean. Owner writes still pass forced RLS. Update `docker/postgres/rls-function-owner.sql` and its provisioning checks in the same layer. This gives a concrete cross-owner check without broadening ordinary tenant queries.

Before reserving removal, refuse nonterminal Runs that hold an overlapping root and unsettled native attempts or background jobs that use an overlapping path. Native tool dispatch must also reject an overlapping pending reservation when an explicit path or working directory differs from the Workspace. A background job retains its use record until its process has settled. A native-attempt use remains until the executor confirms that its effect or process has settled. Run terminality, caller cancellation, and an unknown outcome do not release that use. Unknown native-attempt uses require the same operator recovery as unknown job uses. New Run admission, Workspace changes, and tool/job admission participate in the same ordering.

The reservation survives API disconnects and process crashes. Record the removal request identity before dispatch. Keep an unknown outcome reserved and prohibit automatic mutation replay. Add a read-only daemon removal-status query keyed by that identity, bound to the original canonical path and force choice. It returns pending, succeeded, failed, or unknown without creating or restarting work. Reuse the existing deletion cache for known outcomes. Cache expiry and daemon restart return unknown.

Only a terminal receipt permits automatic reconciliation. A success receipt plus absent worktree registration and directory permits row cleanup. A failure receipt permits release after inspection confirms that the directory and registration remain valid. Unknown outcomes retain the reservation and expose an operator-recovery status. The operator must prove the original operation is quiescent and reconcile filesystem state before an explicit resolution. A path observation or elapsed timeout alone cannot prove quiescence. The implementation must prove these orderings with concurrent integration tests before exposing force removal.

Provide an operator-only maintenance command, `pnpm --filter api repositories:resolve-removal --operation-id <id> --confirm-machine-quiescent`. It is not an owner HTTP action. The operator first stops admission to the affected Machine, stops its daemon and all child processes, and verifies that no original deletion process remains. The flag records that explicit operator attestation; the command must not claim to infer process quiescence from Git paths. Record the attestation, operator identity, and time. Without the flag, the command changes nothing.

With the reservation still held, the command performs authorized read-only inspection through the restarted daemon. An absent directory and absent Git worktree registration resolve as removed. An intact directory and matching registration resolve as failed removal. Any partial or inconsistent result retains protection and reports the mismatch. The command never runs deletion. The UI displays `Removal outcome unknown; operator recovery required` and offers no force retry or unlock. This recovery requires a maintenance interruption on that Machine; it is not part of this development task.

Lost or unknown execution uses need the same explicit recovery. Provide `pnpm --filter api repositories:resolve-path-use --use-id <id> --confirm-machine-quiescent` under operator authority. Reuse the Machine maintenance procedure and record the attestation. Under the Machine coordination lock, require the originating Run to be terminal and each linked job to be terminal or lost. Refuse active, mismatched, or unavailable state. Reconcile daemon job state read-only, then mark only the named use resolved. Do not clear another use or a removal reservation. The command never cancels a Run or terminates a process. Without attestation or consistent quiescent state, retain the use.

Reuse the database coordination conventions demonstrated by `apps/api/src/chats/chat-creation-lock.ts`. Do not hold a tenant database transaction over the daemon call. Add only the durable fields and narrowly privileged checks needed for reservation and use coordination. Enabled and forced RLS remain mandatory for owner records.

This protects activity visible to this installation. External shells and other installations can bypass it. The UI must not describe an idle status as proof that no external process uses the directory.

### D2: Explicit force removal retains authorization

Extend `DELETE /api/v1/checkouts/:id/worktree` with an optional `force` query parameter. Accept only the literal values `true` and `false`, default false, and reject malformed or repeated values with 422. Force removal uses `DELETE /api/v1/checkouts/:id/worktree?force=true`; no request body selects force. Carry that choice through the typed Machine protocol. The daemon adds one `--force` flag only for the explicit force operation. It must not force-unlock a locked worktree or delete its branch.

Both modes verify ownership, configured Machine identity, current path authorization, canonical target identity, and the execution reservation. Both modes require a readable current Git state. Force skips the dirty, unpushed, and missing-base/upstream vetoes only. A failed inspection remains a refusal. A detached HEAD with commits has no branch to retain; the confirmation must state that its commits can become unreachable.

Delete the checkout row only after confirmed filesystem removal. A missing lease remains safe-mode refusal when upstream proof is absent. Force provides an explicit route for this case without reconstructing lost lease history or changing existing migrations.

The confirmation dialog is mandatory for force removal. It names the checkout path, Machine, and latest known ref. It states that staged, unstaged, untracked, and submodule files can be discarded, and that attached branches remain. The destructive button reads `Force remove`. Cancel is the initial focus. Disable duplicate submission while pending. An ordinary removal failure never automatically sends a force request.

### D3: Metadata operations remain separate

Expose the existing `DELETE /api/v1/checkouts/:id` as `Unregister checkout`. Its dialog states that files remain. Preserve the child-worktree conflict and show the children that the owner must address first. Permit metadata-only cleanup when the Machine is offline or path inspection is denied.

Expose `Unlink from project` in the Project repository row menu as well as the detail view. It removes only the Project link and its defaults. Existing Chats retain their stored Workspace paths. Repository-wide unregister remains outside this UI change; it was not requested.

### D4: One catalog and shared detail components

Add an authenticated `/repositories` page linked from application navigation. List repositories with their Project associations and registered checkout count. Include repositories with no Project. Expand a repository into its main checkouts and child worktrees. Reuse the same checkout detail/action components inside the Project repository panel.

Each checkout row shows its kind, Machine, path, current ref observation, and bound Chats. The detail view lists every bound Chat, with the lease Chat identified when present. Use a row action menu for unregister and worktree removal. Keep failure recovery beside the affected row. The layout uses existing shared components and semantic tokens from `DESIGN.md`.

The Project link inventory needs an owner-scoped repository-to-Project read. Return only the fields needed for Project links. The catalog does not walk arbitrary Machine directories or automatically adopt daemon worktree-list entries.

### D5: Live refs use a separate bounded read

Keep `GET /api/v1/checkouts` as the fast durable inventory. Add `GET /api/v1/checkouts/:id/ref` for a current observation. Resolve the checkout under authenticated ownership before any daemon call. Reuse path admission and canonicalization before `ExecutorGit.inspect`. Verify that the reported worktree is the registered root; do not silently report a parent repository after directory replacement.

Return a discriminated result. Success contains `branch`, full `head`, and `observedAt`. Null branch with a commit means detached HEAD. A branch with null commit means unborn HEAD. Failure contains a typed, redacted reason. Unknown or foreign identifiers return 404 without a daemon call. Never return raw remotes or daemon host paths from this endpoint.

Fetch refs for visible checkout rows after inventory loads. Bound concurrent requests to four per browser view. Give each request a five-second deadline propagated through canonicalization and daemon inspection, and cancel it when its row leaves the view. The current `inspect` wrapper does not expose the signal or budget that `askGit` already supports; extend that wrapper and verify daemon cancellation. Refresh on opening the detail view, window focus, and explicit refresh. No continuous polling or Git network fetch is needed.

Show the branch and abbreviated commit together; make the full commit available to copy. Show `Detached HEAD` or `No commits` explicitly. Store successful observations only in the query cache. During a refresh, label the previous result with its observation time. After failure, label it `Last observed` and show the reason. A stored registration branch is never a fresh observation. If no successful observation exists, show `Current ref unavailable`.

## Alternatives

- O1: Extend every catalog list with daemon reads. Rejected because a slow Machine delays durable inventory and multiplies work for selectors that need only IDs.
- O2: Persist live refs to checkout rows. Rejected because a write-on-read adds contention without making the value current after the request.
- O3: Use the existing inspection operation on demand. Selected. Extend its timeout propagation if necessary; do not create another Git parser.
- O4: Pause all admission on a Machine and hold a session lock during removal. A crashed API releases the lock while the daemon's detached deletion can continue, so this alone does not preserve the safety invariant. A durable Machine-wide maintenance gate can preserve safety but makes removal wait for unrelated Runs and jobs on that Machine. D1 accepts the use-record and RLS cost to coordinate only overlapping paths and retain that exclusion after a crash.

## Threats and trade-offs

- R1: Owner A can target owner B's checkout ID. Resolve ownership before admission or daemon access; prove 404 and zero calls.
- R2: A path can change through symlinks or directory replacement. Recheck canonical identity and enforce daemon registered roots before each effect.
- R3: A process crash can leave deletion unresolved. Retain the durable reservation and reconcile the recorded operation without mutation replay.
- R4: Multiple owners can refer to the same physical path. Coordinate physical use across owners and return only a generic conflict.
- R5: A ref can change after inspection. Timestamp observations and recheck all deletion preconditions at mutation time.

## Delivery and rollback

Develop in the supplied isolated worktree. Use disposable Git repositories, isolated test daemons, and test databases. Do not start or stop the production services. Do not use the live database URL or default E2E ports without proving they are unoccupied.

Ship live reads independently first. Then ship execution reservations and force removal as one safety unit. Ship the management UI after both APIs exist. Additive schema changes, if needed for reservations, require generated migrations and negative isolation tests. Do not apply them to the live database during this task.

The force protocol change requires the repository's protocol-version update and coordinated daemon rollout. Old daemons fail closed. Disable the force UI when the API reports an update requirement. Rollback must keep unresolved reservation records and their admission guard until reconciliation completes.

Before enabling physical removal after deployment, stop new admission and drain existing Runs and background jobs that predate path-use records. Update all workers and API processes before resuming admission. Unknown pre-existing jobs require operator reconciliation. Do not infer absent use from an empty new table. This deployment procedure must never run as part of development checks.

## Revision history

- v1 (2026-11-30): Recorded approved D1-D4, live ref reads D5, and the explicit force confirmation requirement.
- v2 (2026-11-30): Specified read-only removal receipts and fail-closed unknown outcomes after inspection of the daemon's in-memory cache. Made inspection deadline propagation explicit.
- v3 (2026-11-30): Independent review identified absent durable job paths and undefined cross-owner coordination. Defined use records, the pinned RLS function, upgrade drainage, and an explicit operator-attested recovery command. Rejected the claim that one force flag removes locked worktrees: installed `git help worktree` requires two flags. Retained locked-worktree regression coverage.
- v4 (2026-11-30): Added explicit operator recovery for lost execution-path uses so retained job records do not block removal indefinitely.
- v5 (2026-11-30): Clarified native-attempt release after executor-confirmed settlement, including terminal Runs and caller cancellation. Replaced the pre-publication statement with the proposal PR reference.
- v6 (2026-11-30): Defined symmetric, segment-aware overlap and the force query parameter. Compared path reservations with Machine-wide maintenance. Corrected the detached/unborn scenario's verb form.
