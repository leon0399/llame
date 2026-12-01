## MODIFIED Requirements

### Requirement: Worktree removal is owner-initiated and guarded

Removal MUST start from an owner action. A Run MUST NOT have access to this action.
The owner MUST use `DELETE /api/v1/checkouts/:id/worktree`.
The optional `force` query parameter MUST accept only `true` or `false`. Its default MUST be false.
Force removal MUST use `DELETE /api/v1/checkouts/:id/worktree?force=true`.
Malformed or repeated `force` values MUST return 422. A request body MUST NOT select force.
Without force, the system MUST refuse uncommitted changes and commits absent from the upstream.
Without force, an unknown upstream MUST cause refusal unless HEAD equals the recorded base commit.
Force MUST bypass only these Git-state vetoes.
Both modes MUST enforce ownership, path authorization, Machine identity, and execution protection.
After successful removal, the system MUST delete the checkout row. The branch MUST remain if HEAD names a branch.

#### Scenario: A dirty worktree is kept

- **WHEN** the owner requests ordinary removal of a worktree with uncommitted changes
- **THEN** the request fails, and the directory and row remain

#### Scenario: A worktree with unpushed commits is kept

- **WHEN** the owner requests ordinary removal and the upstream lacks worktree commits
- **THEN** the request fails, and the directory and row remain

#### Scenario: An unknown upstream fails closed

- **WHEN** ordinary removal has no usable upstream, and its recorded base is absent or differs from HEAD
- **THEN** the request fails, and the directory and row remain

#### Scenario: A fresh worktree with no upstream is removed

- **WHEN** the worktree is clean, has no upstream, and HEAD equals its recorded base commit
- **THEN** the executor removes the directory and the system deletes the row
- **AND** the branch remains

#### Scenario: A clean worktree is removed

- **WHEN** the worktree has no changes or unpushed commits and all other guards pass
- **THEN** the executor removes the directory and the system deletes the row

#### Scenario: A Run cannot remove a worktree

- **WHEN** a Run tries to remove a worktree
- **THEN** no tool or route offers that action to the Run

#### Scenario: Force discards uncommitted files

- **WHEN** the owner requests force removal of a dirty worktree and all other guards pass
- **THEN** the executor removes the directory and the system deletes the row
- **AND** the attached branch remains

#### Scenario: Force permits an absent lease or unpushed commits

- **WHEN** the owner requests force removal without upstream proof or with unpushed commits
- **THEN** those conditions do not prevent removal if all other guards pass

#### Scenario: Force preserves path authorization

- **WHEN** the owner requests force removal of a path that policy rejects
- **THEN** the system refuses the request before any Git operation
- **AND** the directory and row remain

#### Scenario: Force refuses another owner's checkout

- **WHEN** the owner requests force removal with another owner's checkout identifier
- **THEN** the API returns 404 and makes no daemon call

#### Scenario: An invalid force parameter is refused

- **WHEN** the owner submits `force=1` or repeated `force` query parameters
- **THEN** the API returns 422 and makes no daemon call

### Requirement: Worktree removal reads a complete worktree state

Both removal modes MUST read the current worktree state before removal.
The guard MUST treat a gone upstream as unknown.
It MUST count submodule changes as uncommitted changes.
It MUST refuse removal if it cannot read the state.
Ordinary removal MUST apply the Git-state vetoes. Explicit force can bypass those vetoes.

#### Scenario: A gone upstream fails closed

- **WHEN** ordinary removal finds a gone upstream and HEAD differs from the recorded base commit
- **THEN** the request fails, and the directory and row remain

#### Scenario: A dirty submodule keeps the worktree

- **WHEN** ordinary removal finds uncommitted changes only inside a submodule
- **THEN** the request fails, and the directory and row remain

#### Scenario: An unreadable state keeps the worktree

- **WHEN** Git fails or times out before either removal mode can read the state
- **THEN** the request fails, and the directory and row remain

#### Scenario: Worktree removal reads the state method

- **WHEN** the owner requests ordinary removal of a worktree with uncommitted changes
- **THEN** the guard reads `git.state` and refuses removal

## ADDED Requirements

### Requirement: Worktree removal protects live execution

The system MUST refuse physical removal during overlapping use by a nonterminal Run, unsettled native attempt, or unsettled background job.
Paths overlap if they are equal or either is an ancestor of the other on the same Machine instance.
It MUST coordinate removal with new execution admission across owners on the same Machine.
Force MUST NOT bypass this protection.
Conflict responses MUST NOT disclose another owner's records.

#### Scenario: A Run uses a secondary root

- **WHEN** a nonterminal Run uses the worktree through any Workspace root
- **THEN** both removal modes refuse the request and preserve its files

#### Scenario: A Run uses an ancestor of the worktree

- **WHEN** a nonterminal Run uses a Workspace root that contains the worktree directory
- **THEN** both removal modes refuse the request and preserve its files

#### Scenario: Similar path prefixes do not overlap

- **WHEN** a Run uses `/application` and removal targets the physically unrelated `/app` on the same Machine
- **THEN** that use does not prevent removal of `/app`

#### Scenario: A job survives its originating Run

- **WHEN** an unsettled background job uses a directory inside the worktree
- **THEN** both removal modes refuse the request even if its Run is terminal

#### Scenario: A native attempt outlives its Run

- **WHEN** a Run becomes terminal before its native attempt settles on the executor
- **THEN** both removal modes refuse overlap with that attempt
- **AND** caller cancellation or an unknown outcome does not release its use

#### Scenario: Admission races with removal

- **WHEN** execution admission and physical removal target overlapping paths at the same time
- **THEN** the system admits at most one conflicting operation
- **AND** no admitted execution loses its files to that removal

#### Scenario: Another owner uses the same path

- **WHEN** another owner's live execution uses the same physical worktree
- **THEN** removal returns a generic conflict without that owner's identifiers

### Requirement: Physical path aliases preserve removal protection

Admission and removal MUST detect equal and ancestor/descendant physical locations through aliases on the same Machine.
Canonical path spelling alone MUST NOT prove separation.
The system MUST refuse physical removal if identity or mount-topology evidence is incomplete or changes.
Force MUST NOT bypass this check.
Physical identity evidence MUST remain private.

#### Scenario: A Run uses a bind-mounted alias

- **WHEN** a Run uses a bind-mounted alias of the target directory or its ancestor
- **THEN** both removal modes refuse the conflicting physical removal

#### Scenario: A descendant bind mount has a different spelling

- **WHEN** removal targets a bound descendant of a directory that a Run uses through another path
- **THEN** the physical ancestry check refuses removal despite different canonical prefixes

#### Scenario: Mount topology changes after admission

- **WHEN** current mount topology differs from the evidence that protects an active use
- **THEN** physical removal refuses the request and preserves the use

### Requirement: Worktree removal refuses mount points in the target

Both removal modes MUST refuse a mounted target or any mount point beneath it before filesystem mutation.
The API MUST return 409 `worktree_mount_present`.
This check MUST include same-filesystem bind mounts and Git-ignored paths.
Force MUST NOT bypass the check. The system MUST NOT automatically unmount paths.

#### Scenario: An ignored cache mounts another live location

- **WHEN** a Git-ignored directory beneath the worktree mounts a location that a Run uses through another path
- **THEN** ordinary and force removal both fail before mutation
- **AND** mounted contents and Git registration remain intact

#### Scenario: A nested mount has no recorded live use

- **WHEN** the target contains a mount point without a recorded live use
- **THEN** both removal modes return `worktree_mount_present` without mutation

#### Scenario: The worktree root is a mount point

- **WHEN** the removal target itself is a mount point
- **THEN** both removal modes refuse the request before mutation

#### Scenario: A mount refusal reaches the UI

- **WHEN** removal returns `worktree_mount_present`
- **THEN** the UI shows the refusal and offers no force override for it

### Requirement: Operators explicitly resolve unknown execution uses

A lost or unknown execution use MUST retain removal protection until an operator confirms quiescence.
Resolution MUST require operator authority, recorded attestation, and consistent terminal Run and job state.
It MUST resolve only the named use. It MUST NOT cancel execution or clear a removal reservation.

#### Scenario: A lost job lacks quiescence attestation

- **WHEN** an operator requests use resolution without explicit quiescence attestation
- **THEN** the system retains the use and removal protection

#### Scenario: An operator resolves a lost job use

- **WHEN** the operator confirms Machine quiescence and the Run is terminal and the job is terminal or lost
- **THEN** the system records the attestation and resolves only the named use after consistent daemon reconciliation

#### Scenario: Use recovery finds active or inconsistent state

- **WHEN** use recovery finds active execution, a mismatched Machine, or unavailable daemon state
- **THEN** the system refuses resolution and retains removal protection

### Requirement: Unknown removal outcomes retain protection

The system MUST preserve execution protection until it resolves a removal outcome.
A timeout or API restart MUST NOT permit mutation replay or new overlapping execution.
The system MUST delete the checkout row only after confirmed filesystem removal.
An unknown receipt MUST require explicit operator recovery after proof that the original operation cannot continue.

#### Scenario: The API loses the daemon response

- **WHEN** the daemon starts removal and the API loses the result
- **THEN** the system retains the checkout record and execution protection
- **AND** it does not automatically repeat removal

#### Scenario: A daemon restarts before reconciliation

- **WHEN** the daemon cannot report the recorded removal outcome after restart
- **THEN** the system retains execution protection and reports that operator recovery is required

#### Scenario: A failed removal leaves a directory without Git registration

- **WHEN** a failed removal receipt accompanies a surviving directory with no Git worktree registration
- **THEN** the system retains the checkout row and execution protection
- **AND** it reports incomplete removal and requires operator recovery without automatic mutation replay

### Requirement: Operators explicitly resolve unknown removal outcomes

Recovery MUST require operator authority and an explicit attestation that the original removal process cannot continue.
The system MUST record the attestation and inspect the directory and Git registration before it releases protection.
An inconsistent result MUST retain protection. Recovery MUST NOT repeat removal.
An owner UI action MUST NOT release an unknown operation.

#### Scenario: Recovery lacks an attestation

- **WHEN** an operator requests resolution without explicit quiescence attestation
- **THEN** the system refuses the request and preserves the reservation

#### Scenario: An operator confirms completed removal

- **WHEN** the operator attests quiescence and inspection confirms absent directory and worktree registration
- **THEN** the system records the resolution, deletes the checkout row, and releases protection

#### Scenario: Recovery finds inconsistent state

- **WHEN** the directory and Git registration disagree after operator attestation
- **THEN** the system retains protection and reports the mismatch

### Requirement: Force removal requires explicit UI confirmation

The UI MUST open a confirmation dialog before force removal.
The dialog MUST identify the worktree and Machine and explain loss of uncommitted files.
It MUST explain branch retention or detached-commit risk.
Only the explicit `Force remove` action can submit force removal.
Cancel MUST leave all records and files unchanged.

#### Scenario: An ordinary refusal does not escalate

- **WHEN** ordinary removal fails because of Git state
- **THEN** the UI can offer force removal but sends no force request before confirmation

#### Scenario: The owner cancels force removal

- **WHEN** the owner cancels or dismisses the force dialog
- **THEN** the UI sends no removal request

### Requirement: Owners can manage all registered repositories in the UI

The UI MUST list every repository of the owner, including repositories outside Projects.
It MUST group main checkouts by repository and show their linked worktrees as children.
It MUST show Machines, linked Projects, and bound Chats for registered entries.
It MUST retain offline records in the list.
The UI MUST NOT show another owner's records.

#### Scenario: A repository has no Project

- **WHEN** an owned repository has no Project link
- **THEN** the repository catalog lists it and its registered checkouts

#### Scenario: A Machine is offline

- **WHEN** a checkout's Machine is offline
- **THEN** the catalog retains the checkout and marks its current ref unavailable

### Requirement: Metadata removal is explicit in the UI

The UI MUST offer `Unregister checkout` and `Unlink from project` with confirmation.
These actions MUST preserve directories and existing Chat Workspace paths.
Unregister MUST retain the existing child-worktree guard.
Metadata removal MUST NOT require daemon access.

#### Scenario: An offline checkout is unregistered

- **WHEN** the owner unregisters an eligible checkout on an offline Machine
- **THEN** the system deletes its record without a daemon call
- **AND** its files and Chat Workspace paths remain unchanged

#### Scenario: A main checkout has worktree children

- **WHEN** the owner tries to unregister a main checkout with registered child worktrees
- **THEN** the system refuses the request and the UI identifies those children

#### Scenario: A repository leaves one Project

- **WHEN** the owner confirms `Unlink from project`
- **THEN** only that Project link and its defaults are removed
- **AND** the repository remains in the catalog

### Requirement: Checkout trees use one daemon inventory per main checkout

`GET /api/v1/checkouts/:id/worktrees` MUST read one daemon inventory for an owned main checkout.
It MUST return authorized branch, commit, locked, and prunable observations for the main checkout and its linked worktrees.
It MUST verify the registered main root and bound the read with a timeout.
It MUST NOT fetch Git remotes or change records.

#### Scenario: A branch changes outside llame

- **WHEN** another tool switches a branch and the owner refreshes after snapshot expiry
- **THEN** the tree reports the daemon's observed branch and full commit identity

#### Scenario: HEAD is detached or unborn

- **WHEN** the daemon reports a detached HEAD or an unborn branch
- **THEN** the API preserves that distinction and does not invent a branch or commit

#### Scenario: A foreign identifier causes no inspection

- **WHEN** an owner requests another owner's main checkout tree
- **THEN** the API returns 404 and makes no daemon call

#### Scenario: Policy refuses inspection

- **WHEN** the current path policy rejects the main checkout root
- **THEN** the API returns a typed refusal without a Git call

#### Scenario: A removed directory resolves into a parent repository

- **WHEN** the daemon reports a main root different from the registered main root
- **THEN** the API refuses that tree observation

#### Scenario: A linked checkout identifier is refused

- **WHEN** the owner requests the tree with a linked-worktree checkout identifier
- **THEN** the API returns 422 without a daemon call

### Requirement: Observed trees preserve ownership boundaries

The API MUST authorize every observed canonical path before it exposes the entry.
It MUST join only the caller's registered checkouts and Chat associations.
An authorized unregistered entry MUST appear as discovered.
Discovery MUST NOT create records or grant removal authority.
Explicit registration MUST repeat ownership and path checks.

#### Scenario: Another tool creates a worktree

- **WHEN** the daemon lists an authorized worktree without a checkout record for the owner
- **THEN** the tree marks it discovered and offers explicit registration
- **AND** it offers no removal action before registration succeeds

#### Scenario: Another owner registered the same path

- **WHEN** a discovered path has a checkout record only for another owner
- **THEN** the response contains no foreign checkout identifier, lease, or Chat association

#### Scenario: A listed path is denied

- **WHEN** a listed entry fails Machine-root or owner path policy
- **THEN** the response omits its observed path and ref and marks the snapshot partial
- **AND** the response reveals no hidden-entry count

#### Scenario: An owner unregisters a surviving worktree

- **WHEN** an owner unregisters a worktree whose Git registration remains
- **THEN** a later authorized tree read can show it as discovered
- **AND** the read does not recreate its checkout record

### Requirement: Denied observations preserve owner registration metadata

A denied registered entry MUST retain its owner identifiers, kind, Machine, stored locator, and owner Chat associations.
Its observation MUST report `permission_denied` without observed paths, refs, or path-state evidence.
The UI MUST clear its previous observed data.
Stored metadata MUST NOT grant live access.
A denied unregistered candidate MUST remain omitted.
A denied main root MUST clear all live observations in its subtree, including discovered entries.

#### Scenario: Policy revokes live access to an owned registration

- **WHEN** current policy denies the path of a registered child
- **THEN** its owner still sees its stored catalog metadata and a denied observation
- **AND** neither the response nor UI exposes that entry's observed ref or a newly resolved locator

#### Scenario: Policy revokes access to the main root

- **WHEN** current policy or the tool allowlist denies the main checkout read after a successful snapshot
- **THEN** the UI clears main and child observations and removes discovered entries
- **AND** only the owner's stored catalog metadata remains with a denied state

### Requirement: Tree completeness governs absence claims

The tree MUST preserve every registered child row when live data is partial or unavailable.
Only a complete successful inventory can mark an absent registered entry as `Git registration missing`.
That status MUST NOT imply filesystem absence.
`Directory missing` MUST require daemon path evidence.
Reads MUST NOT delete checkout records or prune Git metadata.

#### Scenario: A registered child has no Git registration

- **WHEN** a complete successful inventory omits a registered child
- **THEN** the tree retains its row and marks its Git registration missing

#### Scenario: A partial inventory omits a registered child

- **WHEN** a partial or failed inventory omits a registered child
- **THEN** the tree retains its row with unknown observation state
- **AND** it does not mark its registration or directory missing

#### Scenario: Git retains a stale path

- **WHEN** Git lists a path that the daemon confirms absent
- **THEN** the tree marks the directory missing and preserves the Git registration observation

#### Scenario: A linked directory now contains another repository

- **WHEN** a listed linked directory's Git metadata no longer identifies the queried main checkout
- **THEN** the tree marks its observation unknown and does not present the old listed ref as current

#### Scenario: Git output exceeds the result bound

- **WHEN** Git output exceeds the daemon result bound
- **THEN** the API returns a typed inventory-limit failure and preserves registered rows
- **AND** it does not present a truncated prefix as complete

### Requirement: Tree reads bound aggregate daemon work

Concurrent reads of the same main checkout MUST share in-flight daemon work across API processes.
The daemon MUST bound concurrent catalog listings and cached snapshot memory.
Saturation MUST return a typed busy result instead of an unbounded queue.
Cache hits MUST retain observation time and expiry.
Each response MUST apply current authorization. Removal MUST NOT use cached tree data as its safety proof.

#### Scenario: Multiple views expand the same main checkout

- **WHEN** multiple views request the same uncached tree concurrently through different API processes
- **THEN** the daemon executes one shared Git listing

#### Scenario: Distinct tree reads saturate the daemon

- **WHEN** distinct tree requests exceed the daemon concurrency bound
- **THEN** excess requests receive a typed busy result without another Git subprocess

#### Scenario: One caller cancels a shared read

- **WHEN** one caller cancels while another still awaits the same inventory
- **THEN** the shared operation continues within its original deadline

#### Scenario: Cached metadata has newly denied paths

- **WHEN** current policy denies an entry in a cached observation
- **THEN** the response omits its observed data and reports a partial snapshot
- **AND** a matching owner registration remains as metadata with a denied observation

### Requirement: UI refresh operates on expanded subtrees

The UI MUST fetch one subtree per expanded main checkout rather than one ref per row.
It MUST bound concurrent subtree requests and stop refresh scheduling on collapse.
Focus refresh MUST respect snapshot expiry.
The client MUST NOT automatically retry failed subtree reads.
The UI MUST preserve registered inventory during partial, busy, and offline states.

#### Scenario: An owner expands a checkout with many worktrees

- **WHEN** the owner expands one main checkout
- **THEN** one subtree request supplies its main and linked-worktree observations
- **AND** the UI sends no per-row ref request

#### Scenario: A Machine is offline during expansion

- **WHEN** a subtree read fails because its Machine is offline
- **THEN** the UI retains registered rows and offers explicit refresh
- **AND** it does not start automatic retry chains

### Requirement: Tree display states its freshness

The UI MUST show observed branches and commits with the snapshot observation time.
It MUST distinguish detached HEAD and unborn branches.
A failed refresh MUST show a typed reason.
An availability failure MUST mark any previous snapshot as old.
An authorization refusal MUST clear the affected observations instead.
Partial snapshots MUST show `Some worktrees unavailable`.
Stored registration metadata MUST NOT appear as current daemon data.
One failed read MUST NOT hide the repository inventory.

#### Scenario: A refresh fails after a successful read

- **WHEN** a Machine becomes unavailable after a successful observation
- **THEN** the UI labels the previous snapshot `Last observed` and shows its time

#### Scenario: No successful observation exists

- **WHEN** the first tree request fails
- **THEN** the UI shows `Current worktrees unavailable` and the reason
- **AND** it does not substitute the registration branch as current
