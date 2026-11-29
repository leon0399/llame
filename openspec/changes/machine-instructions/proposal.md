# Proposal

## Why

The instruction chain starts at a registered directory root. It has no place
for notes that apply to a whole Machine, such as which toolchains are present
or which local build commands to avoid. [#2016](https://github.com/leon0399/llame/issues/2016)
asks for the Machine equivalent of a harness-wide instruction file.

## What Changes

- Place `LLAME.md` next to the Machine daemon's `config.toml`. There is no
  configuration key, path override, or setup step beyond creating the file.
- The daemon reports the exact path in its existing root-list response. The
  hub loads it through ordinary audited `read` calls when an existing
  instruction trigger touches the Machine. A missing or empty file contributes
  nothing. No new RPC or directory root is needed.
- The exact path is addressable through the existing file tools, even before
  the file exists. Normal tool permissions govern reads and writes. The
  allowance does not expose `config.toml`, the directory, or any sibling.
- The file appears before the directory chain and in the owner-visible
  instruction metadata. It describes the Machine for all owners who work on
  it. It is not a system prompt or a source of permissions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `machine-daemon`: name and serve one conventional file at an exact path.
- `remote-machines`: use the reported path for the Machine tier without
  changing how directory chains start or where they stop.
- `instruction-files`: add the Machine tier and its scope to the bundle.

## Impact

- The Machine protocol gains one optional field and the required version bump.
  The frozen bootstrap service does not change.
- Operator and reference docs cover the convention, shared audience, and
  permission behavior. The glossary gains **Machine instruction file**.
- No configuration migration, database change, or new UI. General-purpose
  single-file registration and a unified `paths` configuration are out of
  scope. So are per-owner overlays, filename variants, and a Machine facts card.
