# Design

## Context

The Machine daemon already chooses the directory that holds `config.toml`
(`crates/machine-core/src/paths.rs`). The Machine instruction probe already
caches path discovery per Machine per attempt. Directory chains use `fs.stat`
and `fs.list` for discovery and the Run's audited `read` for file bodies.
The chain stops at the containing registered root.

[OpenCode's global instructions](../../../../docs/research/tool-harness/2026-11-27-multi-root-workspaces.md#opencode)
are prior art for the tier. Here the file belongs to the Machine, not to the
hub or an owner's profile.

## D1. One file by convention

Use `LLAME.md` next to the daemon's `config.toml`: `LLAME_MACHINE_CONFIG_DIR`,
then `$XDG_CONFIG_HOME/llame-machine`, then `~/.config/llame-machine`. The hub
must not guess the Machine's home or expand its environment variables.

Do not add an `instructions` setting. Add the conventional file as an exact
entry in the daemon's effective path list. Do not write that entry to `paths`
in `config.toml`. If the operator already lists it, keep one effective entry.

## D2. One path list, two scopes

```toml
paths = [
  "/home/leo/Projects/**",
  "/home/leo/.zshrc",
  "/home/leo/machine-notes.md",
]
```

Parse a terminal `/**` before path normalization. It includes the directory
itself and its descendants. A bare absolute path is exact. `/**` alone covers
`/`. There is no glob expansion or filesystem kind inference. A missing exact
entry is still exact. A directory at an exact address contributes no tree.

Keep lexical checks before probes and resolved-path checks before effects.
Keep the existing recheck. Directory-root operations use only recursive
entries. File stat, read, edit, and write can also match an exact entry.
An exact entry does not admit a directory listing, recursive search, Workspace,
command working directory, or git operations. A write can create the file under
an existing parent but does not create the parent through exact admission.

A request through an exact entry must name that entry. Its resolved target
must also match an exact entry or lie within a registered directory root.
A symlink does not register its target. Use the ordinary write path so an
allowed edit through a file symlink updates the target and preserves the link.
Keep directory-root checks for tree operations and their symlink targets.

The hub's permission mode and applicable tool permission group still govern
calls. Admission is not an allow rule. On a shared Machine, restrict `edit`
and `write` on this path if agents must not change guidance for other owners.
Framing the file below owner requests does not replace that policy.

## D3. Discover and read through existing calls

Replace `ListRoots` with `ListPaths`. `ListPathsResponse.paths` carries one
ordered list of `PathEntry` values. Each value has an absolute `path` and a
`recursive` flag that matches the configuration model. Report effective paths
after dedupe. Include filesystem size only for directory roots.
Directory-only consumers select recursive entries. The hub uses `paths.list`
with the same ordered entries and a required nullable `instructionFile`.
It rejects the old payload instead of supplying compatibility defaults.
The `machine://<name>` listing preserves entry order and distinguishes directory
roots with a trailing separator. Locators have no `/**` suffix.

Leo authorized this breaking protocol redesign during daemon implementation.
The earlier decision to preserve the root-list names no longer applies.

Add optional `instruction_file` with the selected absolute path even if the
file is absent. Leave it unset if the daemon cannot obtain an address. Report
the selected address, not the link target. Bump `protocol.json`; the existing
update-required path handles version skew. Do not change bootstrap.

Use the cached path-list response. Probe that one path and read a non-empty
regular file via the same audited page reader used for the directory chain.
Skip a missing, denied, or unusable file and continue the chain. This needs
neither a special content RPC nor access to the config directory as a tree.

## D4. Scope and precedence

Reuse Workspace entry, native file-tool targets, and admitted Machine prompt
imports as triggers. A Machine file can load even if the trigger has no
containing directory root; no directory chain starts in that case. Use the
selected Machine locator for disclosure and the canonical Machine locator for
dedupe. This keeps the same absolute path on two Machines distinct.
Load once per compaction epoch, with the same body bounds and replay rules as
other instruction files. The exact address does not grant access to any file
named in an import from `LLAME.md`. A write does not replace the stored block; the first
eligible load of a later epoch reads the current file.

Place the file before the directory chain. State that it provides environment
guidance for every owner whose Run works on the Machine. It ranks below owner
requests and narrower instruction files. Treat it as third-party content, not
as part of the system prompt. Personalization and Project instructions retain
their roles.

Machine guidance and its import subtree precede independent directory groups.
The subtree includes directory chains that its imports activate. Keep their
existing depth-first order: imported block, its directory chain, then its nested
imports. Independent Knowledge chains follow the subtree, then independent
Machine chains in first-trigger order. Leo confirmed this tier order during hub
delivery.

## Rollout and rollback

The operator manually replaces each old directory root with the same absolute
address plus `/**`. Use `/**` for `/` and preserve `limits`. Back up
`config.toml` before editing it. The daemon provides no migration command,
legacy parser, or automatic repair. Its parser accepts only `paths` and rejects
legacy or mixed configuration. Coordinate the manual configuration change with
binary replacement. Restore the saved configuration when restoring the old
binary.

The daemon and hub must use the same protocol version. The daemon layer also
updates hub wire consumers, so the merge leaves a matching pair before the
context layer ships. No database change is required. Removing or emptying
`LLAME.md` stops future loads. It does not revoke write access or replace a
block already stored in the current epoch.
