# Design

## Context

The Machine daemon already chooses the directory that holds `config.toml`
(`crates/machine-core/src/paths.rs`). The Machine instruction probe already
caches `ListRoots` per Machine per attempt. Directory chains use `fs.stat`
and `fs.list` for discovery and the Run's audited `read` for file bodies.
The chain stops at the containing registered root.

[OpenCode's global instructions](../../../docs/research/tool-harness/2026-11-27-multi-root-workspaces.md#opencode)
are prior art for the tier. Here the file belongs to the Machine, not to the
hub or an owner's profile.

## D1. One file by convention

Use `LLAME.md` next to the daemon's `config.toml`: `LLAME_MACHINE_CONFIG_DIR`,
then `$XDG_CONFIG_HOME/llame-machine`, then `~/.config/llame-machine`. The hub
must not guess the Machine's home or expand its environment variables.

Do not add `instructions`, `files`, or `paths` to configuration. A configurable
list would solve selection and registration problems this feature does not
have. Keep the existing `roots` key and its directory semantics. If general
single-file registration ships later, it can use the same exact-path rule.

## D2. Exact address, ordinary permission

The daemon supplies the selected `LLAME.md` as an exact address to the file
service. The match adds access for file stat, read, edit, and write on that
name only. It does not add a directory root, permit a directory listing, or
expand the scope of Workspace, command, or git operations. It also does not
create the parent directory. The match remains exact if the file is missing
or if a directory appears at its name.

Keep lexical and resolved-path checks and the existing mutation recheck.
Resolve the config directory as used by the daemon and append `LLAME.md`.
Report the selected file address, not the target of a link at that name. If
the file is a symlink, the target must pass the existing directory-root check.
The exact address does not grant access to an otherwise unregistered target.
The same normal mutation path keeps the link intact on an allowed edit.

The hub's permission mode and applicable tool permission group still govern
calls. Admission is not an allow rule. On a shared Machine, restrict `edit`
and `write` on this path if agents must not change guidance for other owners.
Framing the file below owner requests does not replace that policy.

## D3. Discover and read through existing calls

Add optional `instruction_file` to `ListRootsResponse` on `stead.machine.v1`.
Set it to the selected absolute path even if the file is absent. Leave it unset
if the daemon cannot obtain an address for the file. Leave `roots` unchanged.
Bump `protocol.json`; the existing update-required path handles version skew.
The bootstrap service is unchanged.

Use the cached root-list response. Probe that one path and read a non-empty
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

## Rollout and rollback

The daemon layer adds the protocol field and exact-path access. The hub layer
adds automatic context use. Neither layer changes configuration or database
state. Removing or emptying the file stops future context loads. It does not
revoke write access or replace a block already stored in the current epoch.
