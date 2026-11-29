# Proposal

## Why

Every harness Leo runs has a per-box instruction slot: Claude Code reads
`~/.claude/CLAUDE.md`, omp reads `~/.omp/agent/AGENTS.md`, Codex reads
`~/.codex/AGENTS.md`, and his dotfiles deliver one adapted copy of the same
environment guidance into each of them. llame is the one harness that actually
spans machines, and it has no such slot: the instruction chain starts at the
registered root that contains the target and never reads above it, so
per-repo files are the wrong place for per-box knowledge and nothing else
exists. What a box knows about itself (aarch64, no Node on the server role,
the nix profile trap, which runtimes are pinned where) reaches the model today
only by luck, through whatever a repository's chain happens to carry
([#2016](https://github.com/leon0399/llame/issues/2016)).

The chain bound is correct and stays: roots bound addressing, and widening
them to make `~/AGENTS.md` loadable would trade an instruction problem for an
addressing problem. The gap needs a new admitted scope instead — one optional
file per Machine, served by the component that already owns per-box
configuration: the Machine daemon.

## What Changes

- The Machine daemon resolves one `LLAME.md` in its own configuration
  directory, the directory `config.toml` already lives in, reports the
  selected path in its root-list response, and admits that one path to its
  file service; every other path of that directory stays refused. Reads and
  writes there follow the ordinary permission groups, so an owner whose rules
  allow it can maintain the file from a Run. A missing file changes nothing,
  so a fresh box is unchanged.
- Every instruction-file load on a Machine — Workspace entry, a native
  file-tool target, an admitted Machine prompt import — also loads that
  Machine's file, before the registered-root chain, under the existing
  trigger, once-per-epoch, and permission rules. A Chat that never works on a
  Machine never receives that Machine's file.
- The `instructions` item renders the file as its broadest tier, labelled with
  its Machine locator, and states once that it describes the Machine
  environment for every owner whose Run works on that Machine and ranks below
  the owner's requests. The owner chip lists it; deeper files win where they
  conflict.
- The reference and operator pages document the file, its path resolution, and
  its audience contract: environment guidance only. Personalization owns
  persona; the per-directory chain and Project instructions own project
  guidance. The glossary gains **Machine instruction file**.
- Non-goals: per-owner overlay files for shared boxes (a follow-up if a real
  need appears); `.local` name variants (the whole configuration directory is
  per-box by nature, so tracked-versus-private is provenance outside llame);
  an auto-discovered environment facts card.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `machine-daemon`: the daemon selects the instruction-file path in its
  configuration directory, reports it in the root-list response, and admits
  that one path to its file service for reads and writes.
- `remote-machines`: every Machine instruction-file load also loads the
  Machine instruction file whose path the root list reports, before the
  chain; a daemon that reports no file loads nothing for it.
- `instruction-files`: the Machine instruction file is the broadest tier of a
  bundle, with its own scope statement in the item.

## Impact

- **Rust daemon and protocol** (`apps/machine`, `crates/machine-*`): one
  additive `instruction_file` field on the existing root-list response in
  `stead.machine.v1` plus the required protocol version bump; no new RPC and
  no new message. The guard admits one daemon-resolved path beside its roots;
  every other path of that directory stays refused, and writes follow the
  ordinary permission groups. The frozen bootstrap service does not change.
- **Hub** (`apps/api`): the Machine instruction probe receives the reported
  path with the root list it already fetches, probes it like any chain
  candidate, and the instructions producer includes it in pending trigger
  loads; the item template gains its scope statement.
- **Docs**: `docs/product/reference/instruction-files.md`,
  `docs/product/operator/machines.md`, and the glossary.
- **No database, migration, or web changes**: the owner chip already renders
  instruction metadata, so the file appears there without new UI work.
