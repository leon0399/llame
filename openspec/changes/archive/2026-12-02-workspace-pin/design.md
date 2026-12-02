# Design

## Context

The [Workspace binding](../../../specs/workspace-entry/spec.md) already stores a canonical root and a generation. The [permission modes](../../../specs/permission-modes/spec.md) select operator admission behavior for a Run. Neither represents a restriction selected by the owner for a specific binding.

The [host daemon ADR](../../../../docs/adr/2026-11-20-host-tools-run-through-the-machine-daemon.md) keeps host and remote execution behind the same Machine interface. The [installation resources ADR](../../../../docs/adr/2026-11-20-installation-resources-stay-in-the-installation.md) keeps Knowledge and operator MCP outside that interface. This change preserves both decisions.

## Goals and non-goals

- Use trusted binding state and the existing locator classifier. Do not infer the Machine from a string prefix, a command, or model intent.
- Refuse a wrong target before the Hub dispatches a covered operation. Preserve the existing effect fences and uncertain-outcome handling.
- Do not build a process Sandbox, inspect command text, revoke running jobs, or derive agent grants from the pin.

## Decisions

### Keep one Workspace object on the Chat

Use this logical domain and API shape:

```ts
type WorkspacePin = "workspace-write" | null;

type ChatWorkspace = {
  root: string | null; // Canonical machine://<machine>/absolute/path locator.
  pin: WorkspacePin;
};
```

The root identifies both Machine and directory. Do not duplicate either inside the pin. Keep the existing binding generation internally, outside this object. Owner mutations carry the expected generation. Comparing roots alone misses an A → B → A change. This shape does not mandate unrelated physical database refactoring.

`pin: null` preserves current tool behavior. `workspace-write` restricts direct Machine file writes and Bash working directories and blocks model Workspace transitions. Reads retain existing policies. A possible future `workspace-only` mode would also restrict native filesystem reads, searches, and listings. It is not an accepted value or deliverable of this change. Web, Knowledge, connectors, and installation-managed resources keep their separate policies.

Put the owner control beside the current Workspace in Session details, not in the permission-mode selector. Authenticate the owner and serialize all owner pin or mode changes with Run admission through one shared Chat lock. Refuse them while any Run is nonterminal, including queued and waiting Runs. A pinned Workspace cannot be retargeted or cleared by model calls.

Do not persist a separate pin, Machine, root, or generation snapshot on each Run. Initial execution and recovery load the Chat Workspace into execution context. Failure to load that state denies covered calls rather than treating the Chat as unpinned. Test initial sends, queued follow-ups, and recovery through the shared admission seam. The lifecycle freeze, blocked model transitions, and fail-closed detach make the Chat state sufficient. If later behavior allows retargeting while older Runs remain queued, reconsider persisted Run scope before changing that invariant.

Keep the current attempt's binding re-check and generation-aware detach. Detach clears the root and retains the pin in one transaction. A present root without a pin is an ordinary Workspace. A present root with a pin is a pinned Workspace. A null root with a pin is unavailable. Two null fields mean an ordinary unbound Chat. Store the pin separately from the consumed detach notice. A later attempt cannot restore covered authority merely because the old path exists again. No unavailable pin permits default-Machine fallback. A temporary Machine outage denies dispatch without clearing root or pin.

An owner fork copies the whole Workspace object, including an unavailable pin, and the existing internal generation. Its first Run checks the copied state independently. The Chat-list pin remains a separate concept and is not inherited. The Workspace pin grants no authority. The owner and model get a short explanation of the restriction and its limits, without paths from failed probes. Use existing owner-only binding state, private context items, and tool parts. Public shares and visitor forks omit the Workspace object, private context items, and tool parts. Do not redact ordinary message text or change stored history.

### Check at the Hub before effects, using Machine path metadata

Apply a binding ceiling independently of operator matching and `bypass`. Preserve the existing transition slot for calls that reach it. At that slot, refuse the first model transition for the pin and leave later calls subject to `workspace_transition_conflict`. Refuse before Workspace probes or effects. For Machine mutations and Bash, classify the locator with the same resolver that dispatch uses. Check the Machine and component-wise containment of the projected path before any metadata request. Reject SSH working directories. Retain normal tool policy checks and verify the current delivery before a path probe. Recheck delivery authority before dispatch after the metadata response. Refuse rather than downgrade when the binding or metadata is unavailable.

At `85d43451`, `workspace.ts` uses `fs.stat` for the canonical target of an existing directory. The Hub maps `fs.stat` to `FileService.GetEntry`. The Rust `RootGuard` resolves missing suffixes and symbolic links, but `GetEntry` returns `NOT_FOUND` without the resolved path for an absent entry. Reuse that resolution for preflight, not a Hub loop that guesses a canonical suffix from a failed stat. Add optional canonical destination metadata to `GetEntryResponse` when the root guard admits an absent entry and the existing result is `NOT_FOUND`. Carry that field through the Hub wire handler without changing the existing failure classification. For existing entries, including the pinned root, use the explicit `entry.canonicalPath`. The internal scoped check must never treat the `entry.name` fallback as canonical evidence. An older daemon that cannot verify a destination cannot perform that covered call. Do not push Workspace pin policy into the daemon.

After preflight, dispatch the original projected operation through the existing effect fence. Do not turn a symlink target into a different edit request. A separate path check does not bind the operation to an open directory handle. A concurrent host process can still change a path after preflight. Daemon-side confinement and process restrictions remain separate work.

### Keep the future execution target separate

[oh-my-pi](../../../../docs/research/harnesses/oh-my-pi.md) routes indirect tool calls through the same admission gate. That supports enforcing the pin in dispatch, not relying on what the tool catalog advertises. [OpenClaw](https://docs.openclaw.ai/gateway/sandboxing) separates tool policy from Sandbox placement and Workspace access. [Codex](https://learn.chatgpt.com/docs/agent-approvals-security) enforces its workspace-write policy for processes at the OS layer. Neither is evidence that checking Bash arguments confines processes.

A future Sandbox can start a daemon with the Workspace as its working directory and grant access to the project tree and explicit runtime paths. A provisioned Machine can use that daemon as its execution target. Neither requires changing the meaning of this pin. A future child of a pinned parent inherits or narrows that scope. This proposal does not define spawning, sibling worktree provisioning, or multi-root pins.

## Risks and trade-offs

- **Accidental cross-tree edits.** Check path components, executor identity, canonical targets, and missing destinations. Do not use a raw string prefix.
- **Cross-owner pin changes.** Get identity from authentication, scope storage to that owner, and exercise both owner and non-owner paths in a database-backed test.
- **False sense of isolation.** The owner and model see that Bash still has its native authority. The pin does not stop scripts, connectors, or prior background jobs from having effects elsewhere.
- **One extra Machine request.** Apply preflight only to covered calls in pinned Runs. No new dependency or alternate executor is necessary.

## Migration plan

Existing Chats and Runs start unpinned. Deploy the nullable state before the feature, then switch the API and Run workers together. Do not expose pin controls while a worker that ignores pins can claim work. Preserve stored history and the native operation receipts. Roll back only to a build that enforces stored pins. Before any downgrade to a build without enforcement, stop admission and Run claims, settle pinned work, and have owners remove persisted pins. Do not reopen admission or claims while an accepted Run can still resume without its restriction.

## Revision history

- Amendment v1: replaced persisted Run scope with one Chat Workspace object, lifecycle serialization, fail-closed recovery, and explicit unavailable-pin inheritance.

- Second review: clarified the existing share projection and added regression evidence for unpinned Chats and Runs.
- Initial review: made detach and recovery generation-aware, preserved transition order, made canonical metadata explicit, and closed share and rollback gaps.
