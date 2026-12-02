---
summary: "The native write tool: create a new file or replace an existing one in full"
read_when:
  - you are creating a file or replacing its whole contents
  - you need to know when create and replace refuse
spec: native-file-tools
configured_by:
  - ../../operator/native-files.md
  - ../../operator/knowledge.md
---

# write

## Purpose

`write` creates a new file, or with `replace: true` swaps an existing file's
entire contents. It is the tool for a whole-file change; use
[edit](edit.md) for a partial one.

## Arguments

| Argument  | Meaning                                                          |
| --------- | ---------------------------------------------------------------- |
| `path`    | a locator; a `kb://` locator takes no selector                   |
| `content` | the file's new contents; an empty string truncates to zero bytes |
| `replace` | optional; `true` replaces an existing file instead of creating   |

## Locators

An absolute path on the current Machine, a `file://` alias, a `machine://`
locator, or a `kb://`
locator; while a Workspace is entered, a relative path is resolved beneath its
root on the Workspace's Machine. An absolute path, a `file://` alias, and a
Workspace-relative path run on the current Machine through its daemon and must
be admitted by that Machine's registered paths. See
[locators](../locators/index.md) and
[enter_workspace](enter-workspace.md#bounds).

The selector grammar is not part of `write`. A `kb://` locator that carries one
is refused with `invalid_selector`; on an absolute `path` or `file://` alias a
trailing `:N-M` or `:raw` is part of the filename, so such a write creates or
replaces a file whose name ends in that text. A `machine://` mutation likewise
takes no selector and records its attempt with the locator; it does not bind the
Run to a worker, so a retry on another worker reaches the same Machine. A
session lost after dispatch settles as `outcome_unknown` rather than being
retried; see [machine](../locators/machine.md#behavior).

## Result

A successful write reports the mutated locator and is marked `created` or
`replaced` accordingly, with the written file's line count. A model reads one
status line, with the attribution lines the source adds after it:

```text
created new.ts (216 lines)
```

| Field       | Meaning                                     |
| ----------- | ------------------------------------------- |
| `path`      | the locator the result identifies itself by |
| `created`   | present when create mode ran                |
| `replaced`  | present when replace mode ran               |
| `lineCount` | the written file's line count               |

The written content is not stored: the owner's UI renders it from the call's
`content` argument, and a model never receives it or a diff. A result stored
before this shape can carry `content` and a diff; its status line is unchanged
and the stored content is not rendered.

## Behavior

`write({ path, content, replace? })` creates a new file. A directory root or
Knowledge Space permits creation of missing intermediate directories within
that root. An exact Machine path requires an existing parent unless a directory
root also admits creation of that parent.
With `replace: true`, the tool swaps an existing file's entire contents atomically.
Create mode refuses every existing target with `file_exists` and an intermediate
component that exists as a regular file with `not_regular_file`; on an absolute
path "existing" includes a dangling symbolic link, while a `kb://` locator
refuses a symbolic-link component as `not_found` before the target is reached.
Replace mode asserts an existing regular file and fails an absent or dangling
target with `not_found`, creating nothing. The flag's outcome by target
existence:

| Target | `replace`    | Result                                      |
| ------ | ------------ | ------------------------------------------- |
| absent | absent/false | file created, result marked `created`       |
| exists | absent/false | `file_exists`, bytes untouched              |
| exists | `true`       | contents replaced, result marked `replaced` |
| absent | `true`       | `not_found`, nothing created                |

Replacing an absolute path resolves a symbolic link to its target entry exactly
as `edit` does, preserving that file's permission bits; a `kb://` target must
have an existing regular-file leaf and creates no directory. Empty content
truncates the file to zero bytes. Each mode's refusal message names the other:
`file_exists` points at `replace: true`, and the replace `not_found` states that
omitting the flag creates a new file.

A `kb://` create builds missing directories one component at a time; see
[kb](../locators/kb.md#behavior).

A write is fenced by the same attempt record as every native mutation; see
[mutation recovery](../mutation-recovery.md). A write inside a registered
directory root triggers that directory's instruction chain. An exact Machine
path outside every directory root starts no directory chain. A `kb://` write
triggers its Space's chain. See [instruction files](../instruction-files.md).

In a Run with an active Workspace pin, the Hub checks the projected path and
the Machine-resolved destination before dispatch. Both must be on the pinned
Machine and within the pinned root. For a new file, the check uses the
destination resolved from the deepest existing ancestor. A symbolic link that
resolves outside the root is refused before dispatch. Path changes after this
check can redirect the write and are not prevented by the pin. If the
destination cannot be verified, the Hub refuses the write. A `kb://` write
keeps its owner-scoped Knowledge authority and is not subject to the Workspace
pin. See [Workspace pin](enter-workspace.md#workspace-pin).

## Errors

`file_exists` reports an existing target in create mode, and `not_regular_file`
an intermediate component that is a regular file. `not_found` reports an absent
replace target or a refused `kb://` symbolic-link component. `invalid_selector`
reports a `kb://` locator carrying a selector. A target outside the current
Machine's registered paths fails with `path_not_registered`, and a daemon that
cannot serve before the request is sent fails with `machine_unavailable`. A
connection lost after the request was sent settles as `outcome_unknown`: the
write may have committed, so inspect the file before authoring a new attempt
(see [mutation recovery](../mutation-recovery.md#unknown-outcome)). The shared
vocabulary is in [read](read.md#errors). `workspace_pin_denied` reports a Machine
write whose projected or resolved destination is outside the pin, on another
Machine, or unavailable for verification. Covered calls remain refused until
verification succeeds or the owner removes the pin from an idle Chat.

## Configured by

- [Native files](../../operator/native-files.md) enables the `write` entry, and
  [Machines](../../operator/machines.md) declares the Machine a bare path uses.
- [Personal Knowledge](../../operator/knowledge.md) configures the Knowledge root
  behind `kb://`.

A write is gated by the `write` permission group, described in
[tool-call permissions](../../operator/tool-call-permissions.md).
