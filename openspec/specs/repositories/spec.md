# repositories Specification

## Purpose

The capability gives an owner a catalog of git repositories, and of the
checkouts where each repository exists on an executor. A chat can start from a
known clone or worktree, and the records never own the files.

## Requirements

### Requirement: Repositories are owner-scoped records with a display name

A repository MUST belong to one owner and MUST store a display name. The display
name MUST be one path segment without `/` or NUL, and MUST NOT be `.` or `..`.
Adoption MUST derive the name from the last segment of the canonical remote,
else from the toplevel basename, sanitized to that rule. An alias MUST map one
declared alternate remote to one repository of that owner.

#### Scenario: A display name cannot leave its segment

- **WHEN** the owner submits the display name `team/stead`
- **THEN** the request fails with status 422 and stores no repository

#### Scenario: Adoption derives the display name

- **WHEN** adoption inspects a clone whose canonical remote is
  `github.com/usestead/stead`
- **THEN** the repository display name is `stead`

#### Scenario: A declared alias selects one repository

- **WHEN** the owner declares an alias for a renamed remote and then registers a
  checkout of that remote
- **THEN** the checkout joins the repository that the alias names

#### Scenario: One remote names one repository

- **WHEN** the owner declares an alias for a remote that already names another
  of their repositories, or stores that alias's remote as a repository's
  canonical remote
- **THEN** the request fails with status 409 and stores nothing

### Requirement: The canonical remote comes from the `origin` remote

The canonical remote MUST come from the remote named `origin`. The canonical
form MUST drop the scheme, the credentials, the `.git` suffix, and the slash at
the end, and MUST lowercase the host. URLs that differ only in those parts MUST
map to one repository. A clone without an `origin` remote MUST count as a clone
without a remote, and MUST take its identity from its first checkout.

#### Scenario: Equivalent origin URLs are one repository

- **WHEN** the owner registers a checkout of
  `git@github.com:usestead/stead.git` and then a checkout of
  `https://github.com/usestead/stead`
- **THEN** both checkouts belong to one repository with the canonical remote
  `github.com/usestead/stead`

#### Scenario: A clone without an `origin` remote has no canonical remote

- **WHEN** the clone holds only the remote `upstream` and the owner registers it
- **THEN** the repository stores no canonical remote

#### Scenario: A repository without a remote takes its first checkout as identity

- **WHEN** the owner registers a local clone that has no remote
- **THEN** the repository stores no canonical remote and lists the new checkout

### Requirement: Checkouts record one repository on one executor

A checkout MUST store its repository, its owner, an executor identifier, a
canonical path, and an origin of `registered`, `adopted`, or `created`. One
owner, executor, and path triple MUST hold at most one checkout. The stored path
MUST be the canonical form that the executor reports.

#### Scenario: One repository holds a checkout on each executor

- **WHEN** the owner registers the same repository on the local executor and on
  `machine://nas`
- **THEN** the repository lists two checkouts, one for each executor

#### Scenario: A duplicate executor and path pair is refused

- **WHEN** the owner registers a path that a checkout of that executor already
  holds
- **THEN** the request fails with status 409 and the stored row is unchanged

### Requirement: A Machine checkout stores the canonical Machine locator

Every checkout MUST store the canonical Machine locator
`machine://<name>/<absolute path>` and the Machine name as its executor
identifier. This MUST apply to a checkout on the host Machine. The form MUST be
the same as the stored Workspace root of a chat.

#### Scenario: A Machine checkout names its Machine

- **WHEN** the owner registers the path `machine://nas/srv/app`
- **THEN** the checkout records the executor identifier `nas` and the path
  `machine://nas/srv/app`

#### Scenario: A Machine checkout path equals a binding root

- **WHEN** a chat binds `machine://nas/srv/app` and the owner registers
  `machine://nas/srv/app`
- **THEN** the checkout path is `machine://nas/srv/app`
- **AND** the checkout lists that chat as bound to it

#### Scenario: A host checkout stores a Machine locator

- **WHEN** `machines.default` is the host Machine `devl` and the owner registers
  the path `/home/me/stead`
- **THEN** the checkout records the executor identifier `devl` and the path
  `machine://devl/home/me/stead`

### Requirement: Worktree checkouts are children of a main checkout

Each checkout MUST have the kind `main` or `worktree`. A `worktree` checkout
MUST store its parent `main` checkout and the branch that inspection reports.
The parent MUST belong to the same repository and the same executor. A
`worktree` checkout MUST NOT exist without a parent. A detached HEAD MUST store
a null branch, and a worktree that Stead creates MUST store its branch. A `main`
checkout can store a worktree base directory.

#### Scenario: Worktrees name one main parent

- **WHEN** the owner lists a repository that holds one `main` checkout and two
  worktrees
- **THEN** each worktree names that `main` checkout as its parent

#### Scenario: A worktree parent on another executor is refused

- **WHEN** a worktree record names a parent `main` checkout on another executor
- **THEN** the system refuses the record and stores nothing

#### Scenario: A detached worktree stores no branch

- **WHEN** the owner registers a linked worktree whose HEAD is detached
- **THEN** the worktree row stores no branch and the request succeeds

### Requirement: A main checkout can carry a worktree base directory

A `main` checkout can carry a worktree base directory. The owner MUST set it
with `PATCH /api/v1/checkouts/:id` and a `worktreeBase` field.

The value MUST be on the Machine of that main checkout: a
`machine://<same name>/` locator, or an absolute path when that Machine is
`machines.default`. The system MUST store it as the canonical Machine locator. A
value on another Machine MUST fail with status 422. A `worktree` row MUST refuse
`worktreeBase`.

#### Scenario: A main checkout can set a worktree base directory

- **WHEN** the owner sets a worktree base directory on a `main` checkout
- **THEN** a new worktree of that checkout is created under that directory

#### Scenario: A relative worktree base is refused

- **WHEN** the owner submits `worktreeBase` `trees/stead`
- **THEN** the request fails with status 422 and changes no row

#### Scenario: A worktree base on another executor is refused

- **WHEN** the owner submits `worktreeBase` `machine://nas/srv/trees` for a
  `main` checkout on `devl`
- **THEN** the request fails with status 422 and changes no row

#### Scenario: A worktree row refuses a worktree base

- **WHEN** the owner submits `worktreeBase` for a `worktree` checkout
- **THEN** the request fails with status 422 and changes no row

### Requirement: Worktree leases are informational ownership receipts

A lease MUST record the chat, the worktree checkout, the base reference, the
base commit, and the creation time. The base commit MUST be the HEAD of the new
worktree after its creation. A lease MUST NOT reserve the path and MUST NOT
refuse a second chat. A second chat that binds a leased path MUST succeed. A
lease MUST NOT change how a fork copies the bound Workspace root.

#### Scenario: A second chat binds a leased path

- **WHEN** a second chat enters the path of a leased worktree
- **THEN** entry succeeds and the worktree lists both chats

#### Scenario: A fork copies the binding without a new lease

- **WHEN** the owner forks a chat that holds a leased path
- **THEN** the fork copies the bound Workspace root and the system writes no
  lease

### Requirement: Checkout lists report the lease chat and every bound chat

`GET /api/v1/checkouts?repositoryId=` MUST list the identifiers of the owner's
chats whose Workspace root equals the path of each row, for `main` and
`worktree` rows. It MUST list the lease chat of each `worktree` row. A row
without a lease MUST report no lease chat.

#### Scenario: Two chats on one leased worktree are listed

- **WHEN** two chats bind one leased worktree
- **THEN** the list names the lease chat and both chat identifiers for that row

#### Scenario: A worktree without a lease lists no lease chat

- **WHEN** the owner lists a worktree that no lease records
- **THEN** the row reports no lease chat

### Requirement: Checkout registration inspects the path on its executor

Registration MUST submit one `path` field. The value MUST be one absolute local
path or one `machine://<name>/<absolute path>` locator. The system MUST derive
the executor from that form. Before it stores a row, registration MUST inspect
the path on that executor, and the inspected origin MUST be the authority. A
declared repository that disagrees with it MUST fail with status 422. For a
clone without a remote, the optional repository input MUST select one owner
repository.

#### Scenario: A declared repository that disagrees with the origin is refused

- **WHEN** the owner declares repository A and the inspected origin is the
  origin of repository B
- **THEN** the request fails with status 422 and the system stores no row

#### Scenario: An offline executor refuses registration

- **WHEN** the owner registers the path `machine://nas/srv/app` and that Machine
  is offline
- **THEN** the request fails with `machine_unavailable` and the system stores no
  row

#### Scenario: A clone without a remote joins a named repository

- **WHEN** the owner registers a clone without a remote and names a repository
  that exists
- **THEN** the checkout joins that repository and inspection records the
  canonical path

### Requirement: Registration and removal need a configured executor

Registration and removal MUST derive a configured Machine. An absolute path MUST
use `machines.default`. Without `machines.default`, an absolute path MUST fail
with `executor_unavailable` and status 503. A locator MUST name a configured
Machine. A locator that names no configured Machine MUST fail with
`executor_unavailable` and status 503. In each failure, no git method MUST start,
and the system MUST store no row.

#### Scenario: A Machine that is not configured is refused

- **WHEN** the owner registers `machine://ghost/srv/app` and no Machine named
  `ghost` is configured
- **THEN** the request fails with `executor_unavailable` and stores no row

#### Scenario: A process without a native executor refuses a local path

- **WHEN** the owner registers the absolute path `/srv/app` and the
  configuration has no `machines.default`
- **THEN** the request fails with `executor_unavailable` and status 503
- **AND** no git method starts and the system stores no row

### Requirement: Registration and removal obey the host access policy

`enter_workspace` MUST be offered. A tool that is not offered MUST fail
with status 403 and `tool_not_allowed` before any git call. The
`enter_workspace` group MUST evaluate the submitted `path` and its canonical
form in `default` mode. A rejected value, or no allow, MUST fail with status 403
and `permission_denied`. The group MUST evaluate a locator in its `machine://`
form. After `git.inspect`, the group MUST evaluate the inspected main clone the
same way, as a `main_clone` decision.

#### Scenario: A tool that is not offered is refused before any git call

- **WHEN** `enter_workspace` is not offered and the owner
  registers a path
- **THEN** the request fails with status 403 and `tool_not_allowed`
- **AND** the executor starts no git method

#### Scenario: An unallowed path is refused before any git call

- **WHEN** the owner registers a path that the `enter_workspace` group rejects
- **THEN** the request fails with status 403 and `permission_denied`
- **AND** the executor starts no git method

#### Scenario: A removal on an unallowed path starts no git call

- **WHEN** the owner removes a worktree whose path no allow covers
- **THEN** the request fails with status 403 and `permission_denied`
- **AND** the executor starts no git method

#### Scenario: A rejected main clone behind an allowed subdirectory is refused

- **WHEN** the group allows `/home/dev/src/stead/apps/` and rejects
  `/home/dev/src/stead`, and the owner registers
  `/home/dev/src/stead/apps/web`
- **THEN** the main-clone decision uses `/home/dev/src/stead` and returns reject
- **AND** the request fails with status 403 and `permission_denied` before any
  row is stored

#### Scenario: A Machine locator is evaluated in its locator form

- **WHEN** the group rejects `^machine://nas/srv/` and the owner registers
  `machine://nas/srv/app`
- **THEN** the request fails with status 403 and `permission_denied`
- **AND** the executor starts no git method

### Requirement: Registration and removal map failures to typed statuses

An unknown or foreign identifier MUST answer 404. A duplicate owner path MUST
answer 409. A validation failure MUST answer 422. A path without a repository
MUST answer 422 `not_a_repository`.

A tool that is not offered MUST answer 403 `tool_not_allowed`. The message MUST say that `enter_workspace` is not offered on this installation. A refused path MUST answer
403 `permission_denied`. An executor failure MUST answer 503. Another git
failure or a timeout MUST answer 502 `git_failed` with the redacted standard
error.

#### Scenario: A git failure answers 502

- **WHEN** inspection fails with a git error
- **THEN** the request answers 502 with `git_failed` and the redacted standard
  error
- **AND** the system stores no row

#### Scenario: A git timeout answers 502

- **WHEN** inspection does not end within its timeout
- **THEN** the request answers 502 with `git_failed` and stores no row

#### Scenario: A path that is not a repository answers 422

- **WHEN** the owner registers an absolute path that holds no git repository
- **THEN** the request answers 422 with `not_a_repository` and stores no row

#### Scenario: An outdated daemon answers 503

- **WHEN** registration targets a Machine whose daemon reports another protocol version or answers a git method with UNIMPLEMENTED
- **THEN** the request answers 503 with `machine_update_required` and stores no
  row

#### Scenario: An unknown repository identifier answers 404

- **WHEN** the owner registers a checkout that names an unknown repository
  identifier
- **THEN** the request answers 404 and stores no row

### Requirement: Git calls cannot run repository hooks or monitors

Every git call MUST set `core.hooksPath` to an empty directory and MUST set
`core.fsmonitor` to `false`. A repository configuration MUST NOT start a hook or
a monitor command through the hub.

#### Scenario: A configured hook does not run

- **WHEN** a repository sets a `post-checkout` hook and the owner registers its
  path
- **THEN** inspection succeeds and the hook starts no process

#### Scenario: A configured file-system monitor does not run

- **WHEN** a repository sets a `core.fsmonitor` command and the owner removes a
  worktree
- **THEN** the guard reads the state without the monitor command

### Requirement: Executors expose typed git operations

Each Machine daemon, the host Machine daemon included, MUST offer
`git.inspect`, `git.worktreeAdd`, `git.worktreeList`, `git.worktreeRemove`,
`git.locate`, and `git.state`. The installation MUST NOT run git in process for
a checkout or a Workspace. Each call MUST take typed input and MUST use a
timeout. Each method that starts git MUST pass git an argument vector and use a
fixed environment. Each git failure MUST return a typed result with the git
standard error.

#### Scenario: Owner input reaches git as one argument

- **WHEN** the owner registers a path that holds a `;` character
- **THEN** the Machine daemon receives one argument and starts no shell

#### Scenario: A slow operation stops at the timeout

- **WHEN** a git operation does not end within its timeout
- **THEN** the call ends and returns a typed failure, and no row is stored

#### Scenario: Locate starts no git process

- **WHEN** the system calls `git.locate` on a directory inside a clone
- **THEN** the result names the nearest `.git` entry, and no git process starts

#### Scenario: Host git runs through the host Machine daemon

- **WHEN** the owner registers `/home/me/stead` on the host Machine `devl` and
  the `devl` Machine daemon cannot start
- **THEN** the request fails with `machine_unavailable`
- **AND** no git process starts in the worker or the API process

### Requirement: Git calls refuse option-like caller values

A `name`, a branch, or a `baseRef` that starts with `-` MUST fail as
`invalid_input` before any git process starts. Every other caller value MUST
follow `--end-of-options` or `--`, where the subcommand accepts one. A path MUST
be absolute. A `name` MUST pass the git branch-name rules and MUST NOT hold a
`.` or `..` segment.

#### Scenario: A base ref that looks like an option is refused

- **WHEN** the caller submits `baseRef` `--force`
- **THEN** the call fails as `invalid_input` and no git process starts

#### Scenario: A name with a parent segment is refused

- **WHEN** the caller submits the worktree name `..`
- **THEN** the call fails as `invalid_input` and no directory is created

#### Scenario: A name that starts with a dash is refused

- **WHEN** the caller submits the worktree name `-b`
- **THEN** the call fails as `invalid_input` and no branch is created

#### Scenario: A path with a separator is one absolute argument

- **WHEN** the caller submits the path `/home/dev/src/stead;rm`
- **THEN** git receives that absolute path after the separator as one argument
- **AND** no shell runs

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

### Requirement: Repository and checkout deletion refuses recorded worktrees

Deletion MUST affect records only. Deletion MUST NOT delete a directory on an
executor. A repository that still holds `worktree` rows MUST answer 409
`worktrees_present`. A `main` checkout that still holds child `worktree` rows
MUST answer 409 `worktrees_present`. The answer MUST name
`DELETE /api/v1/checkouts/:id/worktree`. The system MUST NOT cascade those rows.

#### Scenario: A repository deletion with worktrees answers 409

- **WHEN** the owner deletes a repository that holds a `main` checkout and two
  worktrees
- **THEN** the request answers 409 `worktrees_present` and stores no change
- **AND** the answer names `DELETE /api/v1/checkouts/:id/worktree`

#### Scenario: A main checkout deletion with worktrees answers 409

- **WHEN** the owner deletes a `main` checkout that holds two `worktree` rows
- **THEN** the request answers 409 `worktrees_present` and stores no change

### Requirement: A permitted deletion deletes records and never files

A repository without `worktree` rows MUST delete its checkout rows and their
leases. A `main` checkout without `worktree` rows MUST delete its row. A chat
MUST keep its stored Workspace path. A later Run MUST re-check that bound root
as before.

#### Scenario: A permitted deletion deletes no directory

- **WHEN** the owner deletes a `main` checkout with no `worktree` rows
- **THEN** the checkout rows are gone and every directory on the executor stays

#### Scenario: A chat keeps a path whose row is gone

- **WHEN** a chat binds a worktree and the owner deletes that checkout row
- **THEN** the chat keeps the stored path and the next Run attempt re-checks the
  bound root

### Requirement: Repository records are isolated per owner

The datastore MUST enforce owner isolation for repositories, aliases, checkouts,
and leases. A request for another owner's repository or checkout identifier MUST
return not found. A list MUST contain only the caller's records. A request
without an authenticated identity MUST fail closed.

#### Scenario: Another user's repository is not found

- **WHEN** a user requests, updates, or deletes another user's repository
- **THEN** the system returns not found and changes no row

#### Scenario: Another user's checkout is not found

- **WHEN** a user requests or deletes another user's checkout
- **THEN** the system returns not found and changes no row

#### Scenario: Two owners hold the same path on one executor

- **WHEN** two owners register the same path on one executor
- **THEN** both requests succeed and each list holds only that owner's checkout

#### Scenario: A foreign repository selector is not found

- **WHEN** a user registers a checkout that names another user's repository
  identifier
- **THEN** the system returns not found and stores no row

#### Scenario: An alias on a foreign repository is not found

- **WHEN** a user declares an alias on another user's repository
- **THEN** the system returns not found and stores no row

#### Scenario: A worktree parent on a foreign checkout is not found

- **WHEN** a user records a worktree whose parent belongs to another user
- **THEN** the system refuses the record and stores no row

#### Scenario: A lease on a foreign chat is not found

- **WHEN** a lease record names a chat of another user
- **THEN** the system refuses the record and stores no row

#### Scenario: A list holds only the caller's records

- **WHEN** a user lists repositories or checkouts
- **THEN** the response contains only that user's records

#### Scenario: A request without identity fails closed

- **WHEN** a request arrives without an authenticated identity
- **THEN** the system refuses the request and reads no row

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

#### Scenario: A branch changes outside Stead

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

- **WHEN** current policy or a full denial of the tool denies the main checkout read after a successful snapshot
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
