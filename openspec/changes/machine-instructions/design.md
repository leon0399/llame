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

- One optional file per Machine, addressed through one admitted path beside
  the registered roots, with reads and writes decided by the existing
  permission groups.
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

### D2: Discovery, reads, and writes ride the existing calls — no new procedure

Every instruction body on a Machine is already read through the Run's audited
read under the read permission group, and discovery already uses the daemon
`fs.stat` and `fs.list`. The Machine instruction file joins that pipeline
instead of adding a second one.

- **Admission.** The file service admits exactly one path outside registered
  roots: the candidate `<config_dir>/LLAME.md`. `RootGuard::resolve`
  (`crates/machine-core/src/guard.rs`) gains that single path beside its roots
  for every call class, because the guard is class-agnostic today. Calls
  through it behave as calls under a root: symlink resolution, kind, size, a
  result that names the absolute host path, and a write that renames over the
  resolved target, so a dotfiles link survives the edit. The rest of the
  configuration directory keeps the outside-root refusal.
- **Write authority belongs to the permission group.** Admission decides
  reach, not permission. A write to the path passes the same group, clauses,
  and mode as any other path, so an owner whose rules allow writing that
  directory may have the agent maintain the file, and a box that must stay
  hand-authored adds a reject clause. There is no new clause type and no
  write special case.
- **Discovery.** The hub cannot resolve the path by convention, because
  `LLAME_MACHINE_CONFIG_DIR` and `$XDG_CONFIG_HOME` belong to the box. The
  daemon reports the candidate's canonical path in `ListRootsResponse`, one
  optional `instruction_file` field, whether or not the file exists — an
  absent file still names a writable target. The hub's existing `fs.stat`
  decides whether a block renders. The probe already caches the root list
  once per Machine per attempt (`cachedRoots`), so discovery costs no call of
  its own.
- **Protocol cost.** One additive field on one existing response; no new RPC
  and no new message. Every change to `stead.machine.v1` bumps
  `protocol.json`, and the hub then reports mismatched daemons
  update-required, so rollout is the existing replacement machinery.

Alternatives rejected: a dedicated `GetInstructionFile` RPC (review feedback
on #2019 — a second content pipeline for one file, buying nothing over the
read channel every other instruction body already uses); pure convention
(`~/.config/llame-machine/LLAME.md` — silently wrong on every env-overridden
box, and the hub cannot learn the daemon OS user's home); registering the
configuration directory as a root (exposes `config.toml`, `instance.json`,
and `daemon.log` to every tool); a bootstrap `GetInfo` field (the service is
frozen).

### D3: Hub fetch — once per Machine per attempt, inside the probe

`createMachineInstructionProbe` already deduplicates one reachability verdict
and one root list per Machine per attempt; the reported file path arrives with
that cached root list, so discovery costs no call of its own. The producer
probes the path with the same `fs.stat` as the chain and reads the body with
the same page reader, and renders it before the chain. Dedupe, the
once-per-epoch rule, and the `read` allowlist gate are the existing
requirements, reused unchanged. Alternative rejected: load on every Run whose
Workspace sits on the Machine — an eager cost on Chats that never touch the
box, inconsistent with the lazy trigger model.

Freshness: the page reader reads the file at each first load of a compaction
epoch, so an edit applies to the next epoch at the latest, like every chain
file.

### D4: Label, seen key, direct reads, and edits

The block label is the Machine locator of the reported path,
`machine://<name>/.config/llame-machine/LLAME.md`; the seen key is the
canonical path of the read, exactly as for a chain candidate. A later direct
`read` of that locator succeeds, as a direct read of any instruction file
does, and a permission group can target the path with a clause or a reject
clause like any other path. Because the file exists and is admitted, the same
locator is also the edit target, so an owner whose rules allow it updates the
box's guidance from the next Run.

### D5: Framing — one scope sentence, the existing precedence sentence

The item gains, stated once: the file describes the Machine environment, its
audience is every owner whose Run works on that Machine, and it ranks below
the owner's requests. "A deeper file takes precedence over a broader one"
already covers conflicts with repository files. The bundle's third-party
wording extends from "repository and Knowledge" to "repository, Knowledge, and
Machine". Rank carries the load here, not authorship: the file may be written
by an allowed Run, so its statement must lose to the owner and to every
deeper file. The audience contract in the operator documentation completes the
same statement for humans: environment guidance only — Personalization owns
persona, the per-directory chain and Project instructions own project
guidance.

### D6: Symlinks — followed for reads and writes

The per-directory chain already follows symlinked candidates
(`instruction-files`, "Each directory contributes at most one base file and
one local file"), and the dotfiles delivery mechanism depends on it. The
guard's own resolution (`RootGuard::resolve`, with its link-depth bound)
follows the symlink, and the file service writes by renaming over the resolved
target, so an edit keeps the link and updates the dotfiles checkout. The trust
stays equal to `config.toml`: the OS user who can write the file can already
reconfigure the daemon. A checkout the OS user cannot write, such as a Nix
store path, fails the write normally.

## Risks / Trade-offs

- [Shared-box steering: any owner whose Run may write the file reaches every
  owner's Runs] → Rank, audience, and third-party framing bound what the file
  can claim, a reject clause is the operator's control, and per-owner overlays
  are the recorded follow-up if a shared-box need becomes real.
- [A model-written file drifts or contradicts its box] → The write is an
  ordinary audited call with its permission decision, the diff is reviewable
  in the owner's dotfiles, and the file loses to every deeper file.
- [Context budget: one more file on every Machine-touching epoch] → The
  existing per-file 32 KiB cut and the epoch dedupe apply unchanged; a box
  with no file costs nothing beyond the root list the probe already fetches.
- [Stale environment claims] → The page reader reads at each first epoch
  load, so staleness is epoch-bounded like every chain file; the future
  facts card is the structural fix for the discoverable half.
- [The guard exception widens addressing by one path] → One owned path
  resolved by the daemon, under the permission groups; every other path of the
  configuration directory keeps the outside-root refusal, and the delta's
  scenarios pin it (D2, D6).

## Migration Plan

No durable data changes. Rollback is reverting the PRs; a box disables the
feature by removing or emptying the file. Old daemons simply report nothing
until the replacement machinery upgrades them.

## Open Questions

None deferrable: the issue's two open questions (transport shape, disclosure
label) are settled by D2 and D4.
