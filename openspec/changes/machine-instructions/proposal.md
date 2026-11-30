# Proposal

## Why

The instruction chain starts at a registered directory root. It has no place
for notes that apply to a whole Machine, such as which toolchains are present
or which local build commands to avoid. [#2016](https://github.com/leon0399/llame/issues/2016)
asks for the Machine equivalent of a harness-wide instruction file.

## What Changes

- Replace `roots` in the daemon configuration with one `paths` list. An
  absolute path admits one file address. A terminal `/**` admits a directory
  and its descendants. A missing file does not change the reach of its entry.
  Existing directory roots migrate to recursive entries.
- Place `LLAME.md` next to the Machine daemon's `config.toml`. No
  instruction-specific setting or path override is needed.
- The daemon reports the exact path in its path-list response. The
  hub loads it through ordinary audited `read` calls when an existing
  instruction trigger touches the Machine. A missing or empty file contributes
  nothing. No content-specific RPC or directory root is needed.
- The daemon adds `LLAME.md` as an exact entry by convention. The file is
  addressable before it exists. Normal tool permissions govern reads and
  writes. The entry does not expose the directory or siblings unless the
  operator registers them separately.
- The file appears before the directory chain and in the owner-visible
  instruction metadata. It describes the Machine for all owners who work on
  it. It is not a system prompt or a source of permissions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `machine-daemon`: configure exact and recursive addresses and add the
  conventional file.
- `remote-machines`: list both address forms. Directory roots alone still
  anchor chains.
- `instruction-files`: add the Machine tier and its scope to the bundle.

## Impact

- The Machine protocol reports address scope and the Machine instruction path.
  It gains the required version bump.
  The frozen bootstrap service does not change.
- Operator and reference docs cover the convention, shared audience, and
  permission behavior. The glossary gains **Machine instruction file**.
- Existing Machines need a one-time manual configuration migration. The daemon
  provides no legacy parser, migration command, or automatic repair. No database or
  new UI. General glob patterns, per-owner overlays, filename variants, and
  a Machine facts card are out of scope.
