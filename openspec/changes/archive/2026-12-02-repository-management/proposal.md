# Repository management

## Why

Owners cannot discard dirty worktrees, unregister checkouts in the UI, or inspect their complete repository catalog outside Projects. Checkout rows show stored branches even when Git now reports another branch or commit.

## What Changes

- D1: Block physical worktree removal during relevant live execution, including background jobs. Coordinate admission and removal so a concurrent start cannot escape the guard.
- D2: Add explicit force removal for worktrees. Preserve branches and authorization checks. Explain discarded uncommitted files before confirmation.
- D3: Expose checkout unregister and Project unlink actions. Unregister preserves files and existing Chat Workspace paths. Main checkouts with registered child worktrees remain protected.
- D4: Add an owner repository catalog outside Projects. Show all registered main checkouts and worktrees, Machines, Project links, and bound Chats.
- D5: Read one daemon worktree inventory per registered main checkout. Reconcile it with owner records into a tree with current refs, discovered entries, and absent Git registrations. Bound and coalesce daemon reads across browser views and API processes. Distinguish complete, partial, previous, and unavailable observations.

## Capabilities

### New Capabilities

None. The repository capability owns these additions.

### Modified Capabilities

- `repositories`: Force removal, execution protection, daemon-backed checkout trees, and owner management UI.

## Impact

The API repository module, existing Run/job lifecycle queries, Machine Git listing/deletion protocol, and web repository components change. Generated protocol bindings and OpenAPI clients change with their source contracts. Tree reads extend the existing daemon worktree-list operation. No new package is required.

Removal reuses existing lifecycle records and needs no new schema or durable operation framework. The live installation, its database, and its processes are outside this development task.

## Intent and acceptance

Leo approved D1-D4 on 2026-11-30 and requested D5 in the same conversation. Leo explicitly chose unregister with files preserved for ordinary checkouts. The live agent and database must remain operational throughout development.

Leo subsequently approved A6-A8: reconcile real daemon worktrees with registration records, fetch one expanded subtree, and preserve per-path authorization and explicit completeness.

- A1: Force removal discards files only after explicit confirmation and preserves the branch. Permission refusals and live-use refusals remain effective.
- A2: An owner can unregister an eligible checkout and unlink a repository from a Project without filesystem changes.
- A3: The catalog includes owned repositories without a Project and keeps offline checkout records visible.
- A4: A branch switch or commit made outside llame appears after snapshot expiry and refresh. An offline Machine never produces a fresh-looking stored branch.
- A5: Tests cover foreign-owner identifiers, concurrent admission/removal, unknown removal outcomes, and Machine read failures.
- A6: Authorized unregistered worktrees appear as discovered. Registered rows absent from a complete inventory remain visible with absent-registration status. Partial or unavailable reads never prove absence.
- A7: One expansion fetches the main checkout and its linked worktrees together. Concurrent duplicate reads share bounded daemon work.
- A8: Every returned entry passes path policy. Discovery grants no ownership or removal authority. Offline and partial trees preserve owner records without misleading empty states.

## Evidence

- [Current removal guards](../../../../apps/api/src/repositories/checkouts/worktree-removal.service.ts).
- [Existing unregister operation](../../../../apps/api/src/repositories/checkouts/checkouts.service.ts).
- [Current Project unlink menu](<../../../../apps/web/app/(app)/(chat)/projects/[id]/project-repository-sheet-header.tsx>).
- [Existing daemon Git contract](../../../../packages/machine-protocol/proto/stead/machine/v1/git.proto).
- [Authoritative repository behavior](../../../specs/repositories/spec.md).

## Non-goals and assumptions

Do not delete ordinary checkout directories, branches, remote repositories, or Chats. Do not auto-discover or register every Git directory on a Machine. Do not automatically fetch Git remotes. Do not modify the running installation or apply migrations during development.

The catalog starts from registered main checkouts and discovers only their Git-linked worktrees. It never scans arbitrary Machine directories. A tree is a bounded, timestamped observation that can be reused briefly. External processes that bypass llame cannot be identified reliably from Chat records.

## Delivery reference

The proposal branch was created through `gh stack` before these artifacts. [PR #2039](https://github.com/leon0399/llame/pull/2039) owns proposal review. Leo requested the draft PR before issue creation. Issue links and published-revision approval remain prerequisites for implementation. The delivery Project owns live status.

## Scope correction approved 2026-12-01

Leo requested a thin Git removal flow with an explicit force flag and existing
active-use guards. This supersedes the proposed execution-path reservations,
physical identity registry, acknowledgement RPCs, and operator recovery commands.
No new migration is needed. The catalog, metadata actions, and confirmation UI
remain in scope.
