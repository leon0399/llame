# Spec Delta

## MODIFIED Requirements

### Requirement: Fork lifetime is independent and the shared path is unchanged

The destination MUST be a new private, unarchived Chat with the existing title-copy behavior. It MUST NOT inherit a Chat pin or Project membership. Fork creation MUST enqueue no Run. It MUST copy no Run, event, job, cancellation, worker, or native-effect state. An owner fork MUST copy the source Chat's current Workspace binding. That copy MUST include the canonical root, the bound executor identity, and the generation. An owner fork MUST copy the Chat Workspace pin, including when its root is null. The owner-fork binding copy MUST NOT include `workspace_told`, `workspace_told_from`, or the Workspace persisted detach reason. The fork MUST survive source deletion. Receipts for inherited turns resolve only while the original Run exists.

A fork MUST confer no tool authority. Tool calls in a fork MUST be evaluated exactly as in any Chat. The process's permission policy and the caller's identity at call time decide each call. Copied history, receipts, and tool results MUST NOT be read as approvals. No approval or permission state is copied, because none is stored per Chat or per Run.

The shared/public fork path MUST remain the public transcript projection. It MUST receive no `checkpoint` row, digest or skill baseline, usage, timestamp, creation time, or Workspace binding.

#### Scenario: A visitor forks a public compacted Chat

- **WHEN** another user forks the source through the shared/public route
- **THEN** the copy contains only the public transcript projection
- **AND** it has no checkpoint row, baselines, usage, or copied creation time

#### Scenario: A fork calls a tool its source once used

- **WHEN** the owner continues a fork whose copied history contains a completed tool call
- **THEN** the new call is evaluated by the current process policy and the owner's identity
- **AND** the copied result grants nothing the current evaluation would deny

#### Scenario: An owner fork copies a Workspace pin

- **WHEN** an owner forks a Chat whose Workspace binding carries a Workspace pin
- **THEN** the fork carries the Workspace pin with the copied binding
- **AND** its first Run re-checks that pin under the copied Workspace

#### Scenario: A visitor forks a bound public Chat

- **WHEN** another user forks a public Chat whose source has an active Workspace binding
- **THEN** the shared/public copy is unbound and discloses no Workspace root
- **AND** it does not inherit the binding's executor identity, generation, `workspace_told`, `workspace_told_from`, or detach reason
