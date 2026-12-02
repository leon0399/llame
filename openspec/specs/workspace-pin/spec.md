# Workspace pin Specification

## Purpose

A Workspace pin restricts selected tool targets to a Chat's Workspace without a Sandbox.

## Requirements

### Requirement: The owner controls the Workspace pin

The Hub MUST let only the authenticated Chat owner set or remove a Workspace pin. The owner MUST identify the current generation, even after detach. The Hub MUST refuse a new pin without a live binding. The Hub MUST refuse changes for an old generation. The pin MUST persist across Runs.

#### Scenario: An owner pins the current Workspace

- **WHEN** the owner pins the current Workspace of an idle Chat
- **THEN** the owner sees the pin on that Workspace
- **AND** a later Run uses the same pin

#### Scenario: An empty or stale Workspace does not accept a pin

- **WHEN** the owner requests a pin without a current Workspace or with an old Workspace generation
- **THEN** the Hub refuses the request and does not change the Chat

#### Scenario: Another owner cannot discover or change the pin

- **WHEN** an authenticated principal requests the pin state of another owner's Chat or tries to change it
- **THEN** the Hub returns `404`
- **AND** no pin state changes

### Requirement: The Chat owns one Workspace object

The Chat MUST expose one Workspace object with `root` and `pin`. The root MUST be a canonical `machine://` locator or null. The pin MUST be `workspace-write` or null. The Hub MUST reject other pin values. The pin MUST NOT duplicate the Machine or root. A null pin MUST preserve existing tool rules.

#### Scenario: A stricter mode is not available

- **WHEN** the owner requests `workspace-only`
- **THEN** the Hub refuses the value and keeps the Workspace unchanged

### Requirement: Runs inherit the Chat Workspace

Each Run attempt MUST load the Chat Workspace into its execution context. The Hub MUST NOT persist a separate Workspace scope snapshot on the Run. The Hub MUST refuse covered calls if it cannot load the Chat Workspace state. The Hub MUST NOT interpret a state-load failure as a null pin.

#### Scenario: Recovery cannot load Workspace state

- **WHEN** a recovered Run cannot load the Chat Workspace state
- **THEN** the Hub refuses covered calls without fallback

### Requirement: Owner changes serialize with Run admission

The Hub MUST serialize owner pin changes with Run admission under the same Chat lock. The Hub MUST refuse pin changes while any Run is nonterminal. This rule MUST include queued and waiting Runs. The Hub MUST retain its internal generation check across root changes and detach.

#### Scenario: A queued Run keeps its pin

- **WHEN** the owner tries to unpin a Workspace while a pinned Run is in the queue
- **THEN** the Hub refuses the change
- **AND** the Run uses the Chat Workspace pin

#### Scenario: Admission races with an owner pin change

- **WHEN** Run admission and an owner pin change occur concurrently
- **THEN** the shared Chat lock establishes one order
- **AND** admission first causes the pin change to fail
- **AND** pin change first causes admission to use the changed state

#### Scenario: A root returns to an earlier value

- **WHEN** the Workspace changes from A to B and back to A before an old owner request arrives
- **THEN** the Hub refuses that request because its generation is stale

### Requirement: Forks and shares preserve pin boundaries

An owner fork MUST copy the Chat Workspace object, including an unavailable pin. The fork MUST recheck that state before covered calls. The Hub MUST omit structured Workspace state, private pin notices, and private tool parts from public shares and visitor forks. Ordinary transcript text MUST follow existing share rules.

#### Scenario: An owner fork copies the pin

- **WHEN** the owner forks a Chat with a pinned Workspace
- **THEN** the fork inherits the Workspace pin with the copied Workspace

#### Scenario: An owner fork copies an unavailable pin

- **WHEN** the owner forks a Chat with a null root and a Workspace pin
- **THEN** the fork keeps the null root and the pin
- **AND** covered calls cannot use a default Machine

#### Scenario: A share does not expose system pin records

- **WHEN** a visitor reads or forks a public share after a Workspace pin denial
- **THEN** the projection omits Workspace state, private pin notices, and private tool parts, including `tool-enter_workspace` denial parts
- **AND** ordinary transcript text follows the existing share rules

### Requirement: A stale Workspace pin does not grant fallback access

The Hub MUST refuse covered calls if it cannot verify the Chat Workspace. Covered calls are Workspace transitions, Machine `edit`, Machine `write`, and `bash`. Detach MUST clear the root and retain the pin in one transaction. A null root with a pin MUST deny covered calls until owner removal. The Hub MUST NOT substitute a default Machine or root. A temporary Machine outage MUST NOT clear the root or pin.

#### Scenario: The pinned root moves

- **WHEN** the Hub detaches a pinned Workspace because the root resolves to a different directory
- **THEN** the Hub reports the pin as unavailable to the owner
- **AND** the current Run and later Runs cannot dispatch covered tools against a fallback root

#### Scenario: The owner removes an unavailable pin

- **WHEN** the owner removes the unavailable pin from an idle Chat
- **THEN** a later Run uses the ordinary rules for an unbound Chat

#### Scenario: The pinned Machine recovers from a temporary outage

- **WHEN** a later Run verifies the unchanged Workspace after a temporary Machine outage
- **AND** the model requests an otherwise permitted Machine edit within the pinned root
- **THEN** the Hub dispatches the edit without owner removal of the pin
- **AND** the pin still blocks Workspace transitions and out-of-scope targets

### Requirement: Model calls cannot change a pinned Workspace

The Hub MUST refuse `enter_workspace` and `exit_workspace` in a Run with a Workspace pin. The Hub MUST refuse the call before a Workspace probe, worktree creation, or change to the binding. The first refused transition MUST claim the Workspace transition slot of its model step. A later transition call in the same step MUST return `workspace_transition_conflict` with no effect.

#### Scenario: The model asks for a new Worktree

- **WHEN** the model calls `enter_workspace` with a worktree argument in a pinned Run
- **THEN** the Hub refuses the call and does not create a Worktree

#### Scenario: The model tries to leave the Workspace

- **WHEN** the model calls `exit_workspace` in a pinned Run
- **THEN** the Hub refuses the call and keeps the Workspace pin

### Requirement: The Hub checks Machine file mutation targets

In a pinned Run, the Hub MUST admit Machine `edit` or `write` only when projected and resolved paths are within the pinned root. Both paths MUST be on the pinned Machine. For a new file, it MUST verify the destination through the deepest existing ancestor. It MUST refuse unverifiable destinations. Preflight MUST preserve the original mutation target. A concurrent symbolic-link or parent change after preflight can redirect the operation.

#### Scenario: An ordinary edit stays in the Workspace

- **WHEN** the model requests an otherwise permitted edit to a file within the Workspace
- **THEN** the Hub dispatches the edit

#### Scenario: Another spelling does not change the scope

- **WHEN** a relative path, `file:` alias, or `machine://` locator names a path outside the pinned Workspace
- **THEN** the Hub refuses the mutation before dispatch

#### Scenario: A link resolves to a sibling tree

- **WHEN** the path of a file or a new file's parent resolves through a symbolic link to a sibling tree
- **THEN** the Hub refuses the mutation before dispatch

#### Scenario: A new file has a verified destination

- **WHEN** the model requests an otherwise permitted write below missing directories within the pinned Workspace
- **AND** the Machine verifies the destination within the pinned root
- **THEN** the Hub dispatches the write

### Requirement: The Hub checks the Bash working directory

The Hub MUST dispatch `bash` in a pinned Run only on the pinned Machine. The projected and resolved working directories MUST be within the pinned root. The Hub MUST NOT inspect the command for filesystem access. The pin MUST NOT change the authority of the process that runs the command. Preflight MUST preserve the original working directory. A concurrent symbolic-link or parent change after preflight can redirect the operation.

#### Scenario: Bash uses the current Workspace

- **WHEN** the model requests an otherwise permitted Bash command without `cwd` in a pinned Run
- **THEN** the Hub dispatches the command with the Workspace root as its working directory

#### Scenario: Bash names another executor or directory

- **WHEN** `cwd` names an SSH host, another Machine, or a directory outside the pinned root
- **THEN** the Hub refuses the call and starts no process

### Requirement: The pin adds a restriction without granting access

The Hub MUST apply the Workspace pin in every permission mode. The pin MUST NOT change existing restrictions on a tool. The pin MUST NOT restrict reads, Knowledge operations, or connector calls. The Hub MUST report that a Workspace pin does not inspect command text or confine processes, including when the root is unavailable. The Hub MUST use the existing tool rules for Chats and Runs without a pin.

#### Scenario: Bypass does not bypass the pin

- **WHEN** a Run in `bypass` mode requests a Machine mutation outside the Workspace
- **THEN** the Hub refuses the call before dispatch

#### Scenario: An authorized read outside the Workspace still works

- **WHEN** a pinned Run asks to read a file outside the Workspace under an existing allow
- **THEN** the Workspace pin does not block the read

#### Scenario: An unpinned Run uses existing tool rules

- **WHEN** a Run without a pin requests an otherwise permitted tool call
- **THEN** the Hub applies no Workspace pin check
