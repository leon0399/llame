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

#### Scenario: The parent repository policy refuses removal

- **WHEN** current host policy rejects the recorded parent repository
- **THEN** both removal modes refuse the request before Git or file changes

#### Scenario: Force refuses another owner's checkout

- **WHEN** the owner requests force removal with another owner's checkout identifier
- **THEN** the API returns 404 and makes no daemon call

#### Scenario: An invalid force parameter is refused

- **WHEN** the owner submits `force=1` or repeated `force` query parameters
- **THEN** the API returns 422 and makes no daemon call

### Requirement: Worktree removal reads a complete worktree state

Ordinary removal MUST read the current worktree state before removal.
The guard MUST treat a gone upstream as unknown.
It MUST count submodule changes as uncommitted changes.
Ordinary removal MUST refuse removal if it cannot read the state.
Ordinary removal MUST refuse an initialized submodule, even when its files match the recorded commit.
Ordinary removal MUST apply the Git-state vetoes. Explicit force can bypass those vetoes.

#### Scenario: A gone upstream fails closed

- **WHEN** ordinary removal finds a gone upstream and HEAD differs from the recorded base commit
- **THEN** the request fails, and the directory and row remain

#### Scenario: A dirty submodule keeps the worktree

- **WHEN** ordinary removal finds uncommitted changes only inside a submodule
- **THEN** the request fails, and the directory and row remain

#### Scenario: An unreadable state keeps the worktree

- **WHEN** Git fails or times out before ordinary removal can read the state
- **THEN** the request fails, and the directory and row remain

#### Scenario: Worktree removal reads the state method

- **WHEN** the owner requests ordinary removal of a worktree with uncommitted changes
- **THEN** the guard reads `git.state` and refuses removal

#### Scenario: An initialized submodule can hold unpublished history

- **WHEN** a clean initialized submodule matches its recorded commit and holds an unpublished local branch
- **THEN** ordinary removal refuses the request and preserves the submodule history
- **AND** explicit force can discard that history after confirmation

#### Scenario: An uninitialized submodule does not block removal

- **WHEN** the worktree has only uninitialized submodules and all other guards pass
- **THEN** ordinary removal succeeds

#### Scenario: An absent directory does not prove a clean state

- **WHEN** a registered worktree directory is absent
- **THEN** ordinary removal refuses the request and preserves its Git registration
- **AND** explicit force can remove that registration

## ADDED Requirements

### Requirement: Worktree removal protects known active use

Both modes MUST refuse removal when an owned Chat has a nonterminal Run or a job with state `running`.
This rule applies to a Chat bound to the checkout, an ancestor path, or a descendant path.
It also applies to the lease Chat.
The busy check and removal MUST hold the existing checkout and Chat row locks
through deletion. Force MUST NOT bypass the busy check.

#### Scenario: An active Run uses a bound Chat

- **WHEN** a Chat bound to the checkout has a nonterminal Run
- **THEN** both removal modes return 409 `worktree_in_use` without deleting files or metadata

#### Scenario: A background job survives its Run

- **WHEN** a bound or lease Chat has a running background job after its Run ends
- **THEN** both removal modes refuse removal

#### Scenario: An active Run uses an ancestor Workspace

- **WHEN** an owned Chat with an active Run has a Workspace root that contains the selected worktree
- **THEN** both removal modes refuse removal

#### Scenario: New work starts while removal holds the Chat fence

- **WHEN** a new Run or job tries to use a Chat locked by removal
- **THEN** its admission waits until the removal transaction finishes

### Requirement: Worktree removal never follows symlinks

The daemon MUST remove the selected directory entry without resolving it to a
symlink target. It MUST pin ancestor directories without following symlinks.
Recursive deletion MUST unlink nested symlinks without traversing them. Git
registration cleanup MUST use only the selected entry's recorded parent
repository and matching administrative record.

#### Scenario: The worktree path is a symlink

- **WHEN** the owner force-removes a registered worktree whose path is now a symlink
- **THEN** the link and its registration are removed
- **AND** the target's files and worktree registration remain unchanged

#### Scenario: A nested or dangling link is removed

- **WHEN** the worktree contains a nested symlink or its root is a dangling symlink
- **THEN** removal unlinks it without traversing its target

#### Scenario: An ancestor becomes a symlink

- **WHEN** an ancestor of the selected entry is a symlink before its directory is pinned
- **THEN** removal refuses before mutation
- **AND** a later ancestor replacement cannot redirect an already pinned operation

### Requirement: Failed removal preserves the checkout record

The API MUST delete the checkout record only after Git confirms successful
removal. Failure or timeout MUST retain the record and display the error.
The client MUST NOT automatically retry physical removal or escalate to force.

#### Scenario: Git removal fails or loses its response

- **WHEN** Git removal fails or its response is unavailable
- **THEN** the checkout record remains and the owner sees the failure
- **AND** the client sends no automatic retry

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
