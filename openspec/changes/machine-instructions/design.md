# Design

## Context

The instruction chain today starts at the registered root that contains a
target and ends at the target (`remote-machines`, "Machine instruction files
are discovered within the containing root"); nothing above a root is read.
The daemon keeps its per-box state in one configuration directory
(`crates/machine-core/src/paths.rs`: `LLAME_MACHINE_CONFIG_DIR`, then
`$XDG_CONFIG_HOME/llame-machine`, then `~/.config/llame-machine`), already
holding `config.toml` and `instance.json`. The hub resolves a trigger's chain
through `createMachineInstructionProbe`
(`apps/api/src/instructions/machine-instruction-scope.ts`), which caches one
reachability verdict and one root list per Machine per attempt. The frozen
bootstrap service (`apps/machine/src/services.rs`) reports identity and facts;
the main `MachineService` owns `ListRoots` and `GetLimits`
(`packages/machine-protocol/proto/stead/machine/v1/machine.proto`). See
proposal.md for motivation.

## Goals / Non-Goals

**Goals:**

- One optional file per Machine, resolved and read by the daemon alone, with
  no new path authority for hub file tools.
- Reuse of the existing trigger, epoch, dedupe, permission, bound, and
  disclosure machinery, so the file costs no new context-injection concept
  beyond its tier and its framing sentence.
- A delivery path for dotfiles: the file can be a symlink, the same way
  `mkOutOfStoreSymlink` delivers every other harness's global file.

**Non-Goals:**

- Per-owner overlay files on a shared Machine; the audience statement is the
  mitigation until a real need exists.
- Auto-discovered environment facts. The daemon reports `Facts` already;
  a rendered facts card is a separate follow-up.
- Any change to the frozen bootstrap service or to root-guarded addressing.

## Decisions

### D1: Location and name — `$config_dir/LLAME.md`

The daemon's own configuration directory, resolved by the existing
`paths::config_dir()`. Alternatives rejected: a new `~/.config/llame/`
namespace (a second per-box home with no owner, colliding with a future
hub-side CLI namespace); hub-side text in `machines.<name>` configuration
(box knowledge would live far from the box, drift silently, and linger after
decommissioning); registering `$HOME` as a root so the existing walk picks up
`~/AGENTS.md` (converts an instruction problem into an addressing problem;
roots bound addressing). The name `LLAME.md` reuses the instruction-file
vocabulary, outranks nothing (it is the only name), and cannot collide with a
future per-directory concept because no walk ever reaches this directory.

No `.local` variant: the whole directory is per-box by nature. Whether the
file is tracked in dotfiles or hand-written on the box is provenance outside
llame.

### D2: Transport — a new `GetInstructionFile` RPC on `MachineService`

`rpc GetInstructionFile(GetInstructionFileRequest) returns
(GetInstructionFileResponse)` with `{ exists, path, body, size }`: the
canonical path after symlink resolution (the hub's seen key and block label),
the body, and the probed size for the existing 32 KiB cut. Alternatives
rejected: a field on the bootstrap `GetInfoResponse` (the service is frozen,
and handshake caching would defeat epoch freshness); reusing the files service
with a daemon-side allowance outside roots (the files service is the
audited per-call tool channel with request envelopes; a context load is not a
tool call, and widening its guard creates an exception with no owner).

Protocol version bump in `packages/machine-protocol/proto/protocol.json`.
Compatibility both ways: an older hub never calls the RPC; a newer hub
against an older daemon treats the unimplemented status as absence, per the
`remote-machines` delta. The existing daemon-replacement machinery
("An outdated daemon is replaced when it runs no job") upgrades old daemons,
so the absence path is a transition state, not a permanent one.

### D3: Hub fetch — once per Machine per attempt, inside the probe

`createMachineInstructionProbe` already deduplicates one reachability verdict
and one root list per Machine per attempt; the file fetch joins that state,
so any number of same-attempt triggers on one Machine costs one
`GetInstructionFile` call. The fetch result enters the pending trigger set of
every Machine-path trigger, and the producer renders it before the chain.
Dedupe, the once-per-epoch rule, and the `read` allowlist gate are the
existing requirements, reused unchanged. Alternative rejected: load on every
Run whose Workspace sits on the Machine — an eager cost on Chats that never
touch the box, inconsistent with the lazy trigger model.

Freshness: the daemon reads per request (D2 scenario), and the epoch boundary
bounds staleness the same way it bounds every chain file.

### D4: Label, seen key, and direct reads

The block label is the Machine locator of the selected path,
`machine://<name>/.config/llame-machine/LLAME.md`; the seen key is the
canonical path the daemon reported. A later direct `read` of that label fails
closed outside registered roots, exactly as any path above a root does; the
item's framing already tells the model the file is operator content, not an
invitation to edit it.

### D5: Framing — one scope sentence, the existing precedence sentence

The item gains, stated once: the file describes the Machine environment, its
audience is every owner whose Run works on that Machine, and it ranks below
the owner's requests. "A deeper file takes precedence over a broader one"
already covers conflicts with repository files. The bundle's third-party
wording extends from "repository and Knowledge" to "repository, Knowledge, and
Machine". The audience contract in the operator documentation completes the
same statement for humans: environment guidance only — Personalization owns
persona, the per-directory chain and Project instructions own project
guidance.

### D6: Symlinks — followed, like every chain candidate

The per-directory chain already follows symlinked candidates
(`instruction-files`, "Each directory contributes at most one base file and
one local file"), and the dotfiles delivery mechanism depends on it. The
daemon resolves symlinks itself and reports the canonical path, so the trust
stays equal to `config.toml`: the OS user who can write the file can already
reconfigure the daemon.

## Risks / Trade-offs

- [Shared-box steering: a co-user writes the file and reaches every owner's
  Runs] → The audience statement, the third-party framing, and the
  below-owner-requests rank are in the item text; per-owner overlays are the
  recorded follow-up if a shared-box need becomes real.
- [Context budget: one more file on every Machine-touching epoch] → The
  existing per-file 32 KiB cut and the epoch dedupe apply unchanged; a box
  with no file costs one small RPC per attempt.
- [Stale environment claims] → Per-request reads (D2) and epoch-bounded
  staleness; the future facts card is the structural fix for the
  discoverable half.
- [Symlink exfiltration via the config path] → The daemon resolves the
  symlink and serves only that one file; hub tools gain no addressing, and
  the OS-user trust boundary is unchanged (D6).

## Migration Plan

No durable data changes. Rollback is reverting the PRs; a box disables the
feature by removing or emptying the file. Old daemons simply report nothing
until the replacement machinery upgrades them.

## Open Questions

None deferrable: the issue's two open questions (transport shape, disclosure
label) are settled by D2 and D4.
