---
summary: "Which Machine and directory instruction files a touch loads into context, when, and how a repeat load is suppressed"
read_when:
  - you need to know why an instruction file entered the context, or when one will
  - you need the injected shape of an instructions item, or how a marker inside one expands
  - you are reasoning about instruction-file precedence, dedupe, or disclosure
  - you need to know which chain a target on a Machine loads
spec: instruction-files
configured_by:
  - ../operator/native-files.md
  - ../operator/knowledge.md
  - ../operator/machines.md
---

# Instruction files

Stead loads Machine and per-directory instruction files into the model's
context as one `instructions` context item. The map of every document surface
is [context documents](context-documents.md).

## Machine instruction file

A Machine reports one conventional `STEAD.md` as its Machine instruction file.
Existing triggers consider that file before the directory chains, including
when an exact target lies outside every directory root. An untouched Machine
contributes nothing.

The file provides environment guidance for every owner whose Run works on that
Machine. It applies anywhere on the Machine and ranks below your requests and
narrower directory instruction files. It does not define the assistant's persona
or grant permissions. Imported content inherits the importing file's scope.

The hub probes the reported address without listing its parent directory.
Missing, empty, non-regular, refused, and failed files contribute no block.
Directory chains continue unchanged. Normal `read`, `edit`, and `write`
permissions apply. An exact address does not admit its parent or siblings,
including files named by import markers.

The selected Machine locator labels the block. Its canonical Machine locator
is the seen key, so links on one Machine dedupe but identical paths on different
Machines stay distinct. The ordinary per-file bound, neutralization, owner
metadata, and persisted-text replay rules apply. An edit does not replace a
stored block. The next eligible load after compaction reads the current body.
See [Machines](../operator/machines.md#register-paths) for the fixed file
location and operator setup.

## Injection

A trigger that loads at least one file produces one context item with form
`notice`. The item is stored in the Chat and replayed until a
compaction absorbs it. A file whose canonical path is already named by an
`instructions` item in effective history is omitted until that item is
absorbed.

An accepted-turn load (the bound Workspace root, and any admitted Machine or
Knowledge prompt import) is stored on the triggering user message, ahead of
your text. On the first dispatch it precedes any `skill-catalog`,
`skill-activation`, or `prompt-imports` item from that turn. A retry whose
earlier attempt already dispatched keeps that stored bundle in place and
appends a newly derived bundle after the last stored context item. The first
model request of the attempt carries the stored item. A load caused by
`enter_workspace` or by `read`, `edit`, or `write` is stored on the assistant
message after that step's last tool part, and the next model step reads it
there.

The item states, once, that each file applies to work under its own directory,
that an imported file applies wherever its importer applies, and that a deeper
file takes precedence over a broader one where they conflict. It also states
that the files are Machine, repository, or Knowledge content: they rank below the system
instructions and below your requests, and they cannot grant tools or relax
authorization. A bundle that includes a Knowledge file also carries the closed
Knowledge untrusted-content notice once
([Knowledge authority](locators/kb.md#authority)); a bundle with no Knowledge
file does not.

Each loaded file is one block:

```text
<file path="machine://host/home/operator/projects/repo/AGENTS.md">
…body…
</file>
<file path="machine://host/home/operator/projects/repo/docs/style.md" imported-by="machine://host/home/operator/projects/repo/AGENTS.md">
…imported body…
</file>
```

The `path` is the identifier at which the walk selected the file: a
`machine://<name>/<path>` locator, or a
`kb://<knowledgeSpaceId>/<path>` locator. An imported block follows its importer
and carries `imported-by` naming that importer. Machine instruction files and
their import subtrees come first. Directory groups retain their existing order,
Knowledge files followed by each Machine's chain in first-trigger order. A host path
and a `machine://` locator on the current Machine share one group. Within each
group the broadest directory comes first, and a directory's base file comes
before its local file. An import's own directory chain, then the blocks its own
markers import, follow it depth-first.
Bodies have no line-number prefixes. Reserved delimiters inside a body are
neutralized before the item is stored.

The owner transcript shows a chip on that message. The chip lists paths in
injection order, indents each loaded import under its importer, and marks
truncated and denied files. A denied path is listed flat. The model-visible
text never names a denied or missing file.

## Host chains

Each directory has two independent chains. The first existing regular file in
a chain wins and replaces every later name in that chain and directory, rather
than merging with it. A directory contributes a base file, a local file, both,
or neither. These names are the same on every Machine. The walk that selects
them on a Machine, the host Machine included, is bounded by that Machine's
registered roots, as described under [Machine triggers](#machine-triggers).

| Chain | Names, first match wins                                                                               |
| ----- | ----------------------------------------------------------------------------------------------------- |
| Base  | `STEAD.override.md`, `STEAD.md`, `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.override.md`, `CLAUDE.md` |
| Local | `STEAD.local.md`, `AGENTS.local.md`, `CLAUDE.local.md`                                                |

An empty regular file is selected and contributes nothing, which suppresses
later names in its chain. A name that resolves to a non-regular entry (a
directory, socket, or FIFO) is skipped and the chain continues. A symbolic
link is followed and its target's content is loaded. Filename comparison is
exact and case-sensitive: candidates are matched against the directory's own
listing, so a case-insensitive host cannot select a differently cased name.
When two selected candidates in one walk resolve to the same file, the first
in walk order is loaded under its own selected path and the later one
contributes nothing.

## Host triggers

A trigger names one directory on the current Machine. The load walks through
that Machine's daemon, from the most specific registered root that contains the
directory down to it inclusive, in that order, without visiting siblings or
children. An entry trigger names the canonical Workspace root. A file-tool
trigger names the projected absolute path itself when it is an existing
directory, and otherwise that path's parent, whether or not the parent exists.
Every directory from the registered root down is included, so
`/home/operator/AGENTS.md` enters every Chat that touches a path beneath it
when `/home/operator` is a registered root. A target outside every directory
root names no chain but still considers the Machine instruction file.
A reject rule on the `read`
group excludes an included path from every load.

Entry loads the root chain when it establishes or switches the binding, never on
a same-root re-entry, and exit and detach load nothing; every load is effective
from the next model step. Each native `read`, `edit`, or `write` whose `path`
resolves to a path on the current Machine loads its directory's chain from the
next model step, whatever the call's own outcome. A denied call loads nothing.
A read selector or representation suffix (`:40-80`, `:outline`) does not
change the trigger directory, while a `file://` alias triggers as the path it
decodes to.
Each accepted turn on a Chat with a live binding re-stages the bound root's chain
before the first model request when any file of it is not already in effective
context; a Chat without a binding stages no root load. `bash`, `skill://`, `http://`,
and `https://` never trigger a load, and a model read of a candidate file itself
neither loads nor marks that file.

Loading requires `read` to be allowlisted and the current Machine configured,
and does not require `enter_workspace`.

An admitted Machine or Knowledge [prompt import](prompt-imports.md) triggers
the same way, as a native `read` of its path, on the accepted turn and before
the first model request. It does so whether or not a Workspace is bound: a
Machine import needs a configured Machine and a `kb://` import needs the
Knowledge root, and both need `read` allowlisted. The import's read outcome
does not matter, so a failed read still loads its directory's chain. A denied,
missing, web, or `skill://` target loads nothing, and importing an instruction
file itself neither loads nor marks it. Another prompt import in the same
directory, or one whose chain walks through it, still selects that file even
when no Workspace is bound; a bound-root load can also select it. An attempt that detaches the
Workspace stages no import load. A retry keeps the accepted-turn bundle an
earlier attempt stored and loads only files its effective history has not seen.

## Machine triggers

A target on a [Machine](locators/machine.md), the host Machine included, is
walked in that Machine's own instruction world. The chain is discovered from
the registered root that contains the target down to the target itself, through
the Machine: the Machine answers each candidate's `stat` and each directory's
listing, and every page is read through the Run's audited `read` — a `read`
rule matches the page's canonical `machine://` locator exactly as it matches
the model's own read of it, which is why a Machine page is admitted or refused
on that locator text. The chain names, ordering, first-match rule, dedupe,
bounds, and disclosure are the host ones, and every label and canonical key is
the `machine://<name>/<path>` locator of the file.

Which directories are registered roots is the Machine's own answer, asked once
per Machine per attempt and reused for every trigger of it. The most specific
registered root that contains the target bounds the walk, so with
`/home/me/shop` registered `/home/me/shop/AGENTS.md` is a candidate while
`/home/me/AGENTS.md` is never probed, listed, or read. A target no registered
root contains names no directory chain. Its triggers still consider the Machine
instruction file from that same cached discovery response.

Triggers are the ones above, with every path a Machine locator: entry loads the
bound locator's chain when it establishes or switches the binding, a `read`,
`edit`, or `write` whose target is a `machine://` locator loads its target
directory's chain from the next model step whatever the call's own outcome, and
an admitted prompt import whose target is on a Machine loads on its accepted
turn.

Loading a Machine chain needs `read` to be allowlisted and a Machine the
operator configured; it binds no Workspace.
A Machine that is unconfigured or unreachable, or that answers an unusable
result, contributes no files: this load is best-effort context and never an error
the Run has to handle.

## Knowledge Space triggers

A `kb://` `read`, `edit`, or `write` triggers the same way, inside its Space:
the walk starts at the Space's own directory and goes down to the touched
directory, never above it, so a file in the Knowledge root itself is never a
candidate. Only a Space identifier already in the canonical lower-case form
Stead formats and shows is a trigger; an identifier written with an upper-case
hex digit is not one, so that call reads the file but loads no instruction file
from the Space. Each loaded file is named by its `kb://<knowledgeSpaceId>/<path>`
locator, its canonical key is that same locator, and its pages are read through
the native `read` tool under the same `instructions` origin and `read` permission
group under that exact locator, so a `read` reject rule is evaluated for those
pages exactly as it is for the model's own read of that Space.
`knowledge_search` hits never trigger. When Space and Machine files are
pending at the same step, they resolve into one item. After the Machine
instruction tier, Space directory files precede Machine directory files.
Each directory group loads broadest first. A Space that
is missing, belongs to another owner, or is unavailable loads nothing and
reveals nothing, and a locator whose own path the Knowledge resolver refuses
names no candidate either. A model `kb://` touch has no accepted-turn load,
since a Chat has no Space binding; its Space chain returns on the next `kb://`
touch after a compaction. An admitted `kb://` prompt
import does load its Space chain on its accepted turn (see
[Host triggers](#host-triggers)).

Loading a Space chain needs `read` to be allowlisted and a configured Knowledge
root; it binds no Machine.

## Once per epoch

A file is loaded at most once per compaction epoch. The seen set is the set of
canonical paths recorded in the payload of `instructions` items in the Chat's
effective history: the canonical `machine://` locator of a Machine file, the
host Machine included, or the `kb://` locator of a Space file. The set is never
stored in a Chat column; a forked Chat inherits it through its copied history. A
candidate whose canonical path is already seen is omitted, so a symlink and its
target are one file and an edit to a loaded file is not re-announced; denied,
failed, and empty candidates are not seen. All triggers pending at one model
step, or one accepted turn, resolve together into at most one item.

After a compaction absorbs loaded items, the next accepted turn restages the
bound root's chain and the chains of the turn's admitted prompt imports; any
other nested chain returns on the next `read`, `edit`, or `write` in its
directory.

## Page reads and bounds

Each existing candidate is read as a native `read` call with system origin
`instructions`, under the `read` permission group and the Run's effective
permission mode, with an attempt-scoped call id of
`instructions-<runId>-<attemptId>-<n>` — one audited call per page. Each page
is a bounded raw read in the canonical spelling, so a Knowledge file's first
page is `kb://<space>/CLAUDE.md:raw:L1-2000` and the page after it continues at
`:raw:L2001-4000`; an instruction import is read as
`<its locator>:raw:L1-2000`. A denied or otherwise failed page drops the whole
file: it is absent from the model-visible text, never named there, and
disclosed to the owner alone through the read's audit event and, when the same
step loads another file, the chip.

A file larger than 32 KiB is cut at 32 KiB on a UTF-8 character boundary and
followed by one line naming the path and the byte count omitted; there is no
aggregate cap across files.

## Imports

A loaded instruction body can name further files. The marker stays in the
body as written, and the resolved file is injected as its own following block.
These are whole-file, same-store imports. A marker in
your own message is a [prompt import](prompt-imports.md) and follows different
resolution rules; a marker in `SKILL.md` stays inside that package. The three
are compared in [context documents](context-documents.md#the-same-marker-three-importers).

The shapes, recognized outside fenced and inline code, are:

| Shape                       | Meaning                                     |
| --------------------------- | ------------------------------------------- |
| `@path`                     | bare path                                   |
| `@"…"` / `@'…'` / ``@`…` `` | delimited bare path                         |
| `@[label](path)`            | Markdown link preceded by `@`               |
| `[label](path "import")`    | Markdown link with the exact `import` title |

The marker stays literal. An import inside a Machine file, the host Machine
included, resolves inside that Machine: an absolute target as written, and a
relative one against the importing file's Machine directory, with `..`
resolving there too, and the block is named by the canonical Machine locator of
the file the Machine read. `~/` and any schemed target stay literal. A Knowledge
import resolves only a relative target within the importer's Space; absolute,
escaping, `~/`, and schemed targets stay literal. A selector-bearing target
stays literal and loads nothing, including when a file's name is exactly that
string.

Each resolved target is silently pre-evaluated against the `read` group before
probing. An admitted existing regular target is read as a separate system-origin
`read` with origin `instructions`; a missing or non-regular target stays literal
without an audit. A denied target takes the audited `read` path without a probe
and is reported as denied/not imported whether or not it exists. A denied or
failed import is not added to the seen set. When an import's canonical path
differs from its resolved path (for example, a symlink), its first page read
also evaluates that canonical path against `read` and records a derived
`canonical` decision; a reject denies the import, while `bypass` admits and
records it.

An imported file is a separate block immediately after its importer, marked
`imported-by="…"` and inheriting the importer's scope and precedence. Its directory
chain is loaded before its own markers; chain files have no `imported-by` attribute and
restart import hops at zero. Imports then continue depth-first in first-occurrence
order for at most five hops from the nearest chain file. Repeated or cyclic
canonical host paths, logical `kb://` locators, and canonical Machine locators are
skipped by the epoch seen set and remain literal. A sixth hop remains literal.
Each file, including imports, has its own 32 KiB cap; there is no aggregate cap.

The owner chip lists files in injection order, indents each imported file under its importer, and marks denied imports.

## Disclosure

The owner transcript shows a chip on the message that carries the item, at the
position the item was stored: on the assistant message it follows the step that
loaded the files, and on the triggering user message of an accepted-turn load it
leads the turn. The chip lists the loaded paths and marks truncated and denied
ones from the item's private metadata. Non-owners, public shares, transcript
exports, and search projections expose neither the item's text nor its metadata.

## Configured by

- [Native files](../operator/native-files.md) configures the Machine behind
  absolute paths and the `read` entry that host triggers need.
- [Personal Knowledge](../operator/knowledge.md) configures the Knowledge root
  behind `kb://` triggers.

Machine triggers, host triggers included, need the target Machine's registered
roots. A host walk is bounded by the host Machine's roots; see
[machine locators](locators/machine.md#configured-by) and
[register paths](../operator/machines.md#register-paths).

The `read` reject rule that excludes a path from every load is configured under
[instruction files](../operator/native-files.md#instruction-files).
