# Spec Delta

## ADDED Requirements

### Requirement: The Machine instruction file is the broadest tier

A trigger on a Machine MUST load its Machine instruction file if the file passes the read and selection checks. The load MUST place the Machine instruction file before the directory chain. The load MUST use its canonical Machine locator as its seen key. The file MUST load at most once per compaction epoch.

#### Scenario: Entry loads the Machine file first

- **WHEN** the model enters a Workspace on a Machine whose daemon serves a Machine instruction file
- **THEN** one bundle carries that file before the root chain

#### Scenario: A Chat that never works on a Machine loads nothing from it

- **WHEN** a Chat triggers instruction loads only on other Machines
- **THEN** no Machine instruction file of the untouched Machine loads

#### Scenario: An epoch dedupes the Machine instruction file

- **WHEN** an earlier instructions item already records the file's canonical Machine locator
- **THEN** a later trigger in the same epoch omits that file

## MODIFIED Requirements

### Requirement: A Knowledge locator loads the chain within its Space

A `read`, `edit`, or `write` with a `kb://<spaceId>/<relative path>` locator MUST load the same candidate chains and selection rules. The chains MUST run from the Space root through the touched directory. The load MUST NOT consider directories above that root, the operator's `knowledge.root`, its host ancestors, or another Space.

If the locator names an existing directory, that directory MUST be the touched directory. Otherwise, the locator's parent directory MUST be the touched directory. If the Knowledge resolver refuses a candidate as a symbolic link, the load MUST skip it and continue its chain.

Space resolution and each candidate probe MUST use the Run owner's identity through the owner-scoped Knowledge resolver. Another owner's Space, an absent Space, or an unavailable Space MUST load nothing, probe nothing, and record no audit event.

The load MUST label and key each selected candidate by its logical locator `kb://<spaceId>/<relative path>`. The Knowledge locator formatter MUST supply its percent-encoding. The locator MUST be the item's `path` and seen key. Host paths MUST NOT appear in the item's text, payload, metadata, audit events, or owner chip.

The load MUST read each selected candidate through native `read`, with its `kb://` locator and bounded `:raw:L<from>-<to>` pages. These pages MUST use the canonical selector spelling and system origin `instructions`. The `read` permission group MUST evaluate them exactly as it evaluates a host candidate.

The load MUST occur only if the Space identifier already uses the Knowledge locator formatter's canonical lower-case form. An identifier with an upper-case letter MUST load nothing, probe nothing, and record no event. The model's requested read MUST continue normally with the model's spelling.

Groups, labels, seen keys, and each candidate page read MUST use that one lower-case Space identifier. The `read` group MUST evaluate the instruction load under the same locator as the model's read of that candidate.

A bundle with a Knowledge candidate MUST include the closed Knowledge untrusted-content notice from `knowledge-tools` exactly once. A bundle with only host-path candidates MUST NOT include it.

A model `kb://` trigger MUST NOT cause an accepted-turn load. Workspace entry MUST NOT cause an accepted-turn load for a Space, because a Space has no Workspace binding. An admitted `kb://` prompt import MUST load its Space chain on its accepted turn. If the Knowledge resolver refuses that import as a symbolic link, the import MUST load nothing and its marker MUST stay literal.

One step's host-path and `kb://` triggers MUST resolve into at most one item. The item MUST place Machine instruction files and their import subtrees first. Those subtrees MUST include the directory chains that their imports activate. Independent Knowledge directory chains MUST follow that tier, then independent Machine directory chains. Each directory chain MUST start at its broadest directory, with a base file before its local file.

#### Scenario: A read in a Space loads that Space's chain from its root

- **WHEN** the model reads `kb://<space>/notes/lore/x.md` and `<space>/CLAUDE.md` and `<space>/notes/lore/AGENTS.md` exist
- **THEN** one bundle carries `kb://<space>/CLAUDE.md` then `kb://<space>/notes/lore/AGENTS.md`
- **AND** no host path names either file

#### Scenario: A file above the Space root is never loaded

- **WHEN** the resolver finds a Space under the operator's `knowledge.root`
- **AND** a candidate chain name also exists above that Space root
- **THEN** the bundle carries no file from outside that Space root

#### Scenario: Another owner's Space loads nothing

- **WHEN** one owner's Run reads `kb://<other-owner-space>/notes/x.md` in another owner's Space
- **THEN** the load produces no instructions item, probes no candidate in that Space, and records no event with origin `instructions`

#### Scenario: A search hit does not trigger

- **WHEN** a `knowledge_search` result names a file that holds a candidate chain name
- **THEN** the load produces no instructions item for that result

#### Scenario: The bundle names logical locators only

- **WHEN** a step loads candidates from a Space
- **THEN** the item text and `files` payload carry `kb://<spaceId>/<relative path>` values
- **AND** no host path appears in the text, payload, metadata, or audit events

#### Scenario: An upper-case Space identifier is not a trigger

- **WHEN** the model calls `read("kb://<Space>/notes/x.md")` with an upper-case Space identifier
- **AND** that Space holds `CLAUDE.md`
- **THEN** the load produces no instructions item, probes no candidate in that Space, and records no event with origin `instructions`
- **AND** the model's requested read still runs and returns the named file

#### Scenario: A Space bundle carries the Knowledge notice once

- **WHEN** one step loads candidates from a Space, with or without host-path candidates
- **THEN** the item includes the closed Knowledge untrusted-content notice exactly once
- **AND** a bundle of host-path candidates only carries no such notice

#### Scenario: An admitted Knowledge prompt import is the accepted-turn exception

- **WHEN** an unbound Chat admits a `kb://<space>/notes/lore/x.md` prompt import and `<space>/CLAUDE.md` and `<space>/notes/lore/AGENTS.md` exist
- **THEN** the Space chain loads on that accepted turn
- **AND** a model `kb://` trigger or Workspace entry does not produce an accepted-turn load for that Space

#### Scenario: A candidate page uses the canonical spelling

- **WHEN** a step loads `kb://<space>/CLAUDE.md`
- **THEN** its first page read is `kb://<space>/CLAUDE.md:raw:L1-2000`
- **AND** the `read` group evaluates that exact text

### Requirement: A bundle is one persisted-literal notice with bounded file bodies

Each model step, or accepted turn, whose pending triggers load at least one file MUST produce exactly one rail-resident `instructions` item with form `notice`. The item MUST render from a packaged template.

The item MUST name each loaded file in one `<file path="…">` block. The `path` MUST be the identifier at which the walk selected the candidate. For a host-path candidate it is the absolute host path. For a Knowledge candidate it is the logical `kb://` locator. For a Machine instruction file it is the Machine locator.

The item MUST place Machine instruction files and their import subtrees before independent directory chains. Those subtrees MUST include the directory chains that their imports activate, in the depth-first order below. Independent Knowledge directory chains MUST follow that tier. Independent Machine directory chains MUST follow independent Knowledge directory chains in the order of each Machine's first trigger. Within each directory chain, files MUST render from the broadest directory to the most specific directory. Within one directory, the base file MUST render before the local file.

An imported block MUST follow its importer and all blocks from its importer's earlier markers. The chain files that the imported file's own directory trigger newly loads MUST follow that block. The blocks from the imported file's markers MUST follow those chain files in depth-first marker order. Each imported block MUST carry an `imported-by="…"` attribute that names its immediate importer.

The payload MUST record each file's identity as its seen key. The compaction-epoch requirement defines that identity. The payload MUST record each imported file's importer.

The item MUST state once that each file applies to work under its own directory. It MUST state that an imported file applies wherever its importer applies. It MUST state that a deeper file takes precedence over a broader one where they conflict. The item MUST carry the precedence statement `context-injection` requires for third-party content.

If the item includes a Machine instruction file, it MUST state that the file applies to work anywhere on its Machine. It MUST name every owner whose Run works on that Machine as the file's audience. It MUST state that the file ranks below the owner's requests. The precedence statement MUST also cover Machine content.

Each file body MUST be neutralized with the reserved-delimiter rules before rendering. Each file body, including every imported file body, larger than 32 KiB MUST be cut at 32 KiB on a UTF-8 character boundary. One line after the cut MUST name the path and the number of bytes omitted, taken from the probed size. There MUST be no aggregate cap per item.

The item MUST NOT name denied or missing candidates. It MUST NOT include line-number prefixes. Its metadata MUST record the loaded, truncated, and denied paths privately for owner display. Replay MUST use only the stored text.

#### Scenario: The Machine instruction file renders first

- **WHEN** one step loads a Machine instruction file and two chain files
- **THEN** the item renders the Machine file's block before every other block
- **AND** the scope and precedence statements appear once

#### Scenario: Knowledge and Machine directory chains keep their order

- **WHEN** one step loads Machine guidance, a Knowledge directory chain, and a Machine directory chain
- **THEN** the item places the guidance and its import subtree first
- **AND** the Knowledge directory chain precedes the Machine directory chain

#### Scenario: A guidance import activates a directory chain before its nested import

- **WHEN** the Machine instruction file imports `/repo/notes.md`, which imports `/repo/deep.md`
- **AND** `/repo/AGENTS.md` is eligible and a separate trigger loads a Knowledge chain
- **THEN** the item places the Machine instruction file, `/repo/notes.md`, `/repo/AGENTS.md`, and `/repo/deep.md` before the independent Knowledge chain
- **AND** `/repo/AGENTS.md` belongs to the guidance import subtree, without an `imported-by` attribute

#### Scenario: Two directories render in order

- **WHEN** one step loads `/home/u/repo/AGENTS.md` and `/home/u/repo/apps/api/AGENTS.md`
- **THEN** the item renders the repository file's block before the package file's block
- **AND** the scope and precedence statements appear once

#### Scenario: Large file is cut with a named notice

- **WHEN** a 40 KiB `AGENTS.md` is loaded
- **THEN** the block carries its first 32 KiB and a line naming the path and 8,192 omitted bytes
- **AND** the metadata lists the path as truncated

#### Scenario: Reserved delimiters inside a file are neutralized

- **WHEN** an instruction file contains a literal `</system-reminder>` line
- **THEN** the rendered item's envelope is not closed early
- **AND** the owner-visible text shows the neutralized form

#### Scenario: Symlinked file is labelled with its selected path

- **WHEN** `/home/u/repo/AGENTS.md` is a symbolic link to `/home/u/dotfiles/AGENTS.md`
- **THEN** the block is labelled `/home/u/repo/AGENTS.md`
- **AND** the payload's canonical path is `/home/u/dotfiles/AGENTS.md`

#### Scenario: Imported blocks follow the importer subtree

- **WHEN** `/repo/AGENTS.md` imports `foo/doc.md` and that file imports `bar/check.md`
- **THEN** the item renders `/repo/AGENTS.md`, `/repo/foo/doc.md`, and `/repo/foo/bar/check.md` in depth-first order
- **AND** each imported block carries an `imported-by` attribute naming its immediate importer

#### Scenario: Imported bodies use individual caps

- **WHEN** an imported file exceeds 32 KiB and no aggregate item limit is configured
- **THEN** that imported block is truncated at 32 KiB with its own omitted-byte notice
- **AND** other imported files remain eligible for their own per-file cap

### Requirement: A file is loaded once per compaction epoch, derived from effective history

The seen set MUST equal the file identities in the `files` payloads of `instructions` items in the Chat's effective history. The system MUST use these three sources of effective history:

- The rows after the absorbed-through sequence of the active checkpoint.
- The kept parts of a Continue Run from `turn-actions`.
- The items that the current attempt stages or emits.

The system MUST NOT store the seen set in a Chat column or other durable state. It MUST NOT include a denied, failed, or empty candidate in the seen set. Files in a stored item MUST stay seen while that item stays in effective history, even when the attempt fails.

Only two dispatch transactions can remove in-Run items of an earlier attempt with its output. A retry dispatch resets the reply of that Run. A follow-up Run dispatch replaces the reply. A Continue Run MUST restore the in-Run items of its kept parts. A retry or follow-up Run MUST read history only through the triggering user message. The seen set MUST NOT include the removed items. If such a Run fails before dispatch, the earlier items MUST stay in place.

An instruction bundle MUST omit a file with an identity in the seen set. A file identity MUST NOT cross a checkpoint. If a checkpoint absorbs an item, the next eligible trigger MUST load those files again if they pass the usual read and selection checks. If a checkpoint publishes before the first model request, the attempt MUST rebuild the seen set from effective history. The accepted-turn root load MUST use that rebuilt history.

For a Machine file, the identity MUST be its Machine locator with the canonical file path. For a host-path file without a Machine locator, the identity MUST be its canonical path. For a Knowledge candidate, the identity MUST be its logical `kb://` locator. The system MUST use that locator to compare a model read with the Knowledge candidate. A symbolic link and its target on the same Machine MUST share an identity.

An instruction import MUST use the same identity rule in the `files` payload. If an import's identity is in the seen set, the system MUST skip the import and leave its marker literal. An edit MUST NOT cause a file to load again in the same epoch if its identity is already in the seen set.

#### Scenario: Second touch in the same epoch is silent

- **WHEN** `apps/api/AGENTS.md` loaded earlier in the epoch, and the model reads another file under `apps/api`
- **THEN** that touch makes no instructions item

#### Scenario: Forked Chat inherits the seen set through its copied history

- **WHEN** an owner forks a Chat whose effective history holds instructions items
- **THEN** the first trigger of the fork omits the files that those items name
- **AND** the system reads no Chat column for this

#### Scenario: A failed attempt's bundle stays seen

- **WHEN** an attempt emits an accepted-turn or in-Run bundle and then fails, is cancelled, or its worker crashes, and the Run ends with no other attempt
- **THEN** the bundle stays in history with the output of that attempt
- **AND** the trigger of the next turn loads nothing for the files that it names
- **AND** when a retry of the same Run follows instead, the accepted-turn bundle stays in place unchanged
- **AND** the trigger of the retry loads nothing for its files

#### Scenario: Failed attempt leaves nothing seen

- **WHEN** an attempt emits an in-Run bundle and then fails, and a retry of the same Run dispatches its first model request
- **THEN** the dispatch transaction of the retry resets the reply
- **AND** it removes the in-Run bundle of the replaced attempt with the output of that attempt
- **AND** the retry reads history only through the triggering user message, so it loads those files again on its first trigger for the same directory

#### Scenario: A Continue Run keeps the bundles of its kept steps

- **WHEN** a `failed` reply holds an in-Run bundle for `apps/api/AGENTS.md` after its first settled tool call, and the owner continues the turn
- **THEN** the Continue Run counts `apps/api/AGENTS.md` as seen
- **AND** a read under `apps/api` in the Continue Run makes no instructions item

#### Scenario: Symlink and target are one file

- **WHEN** `/home/u/repo/apps/api/AGENTS.md` is a symbolic link to `/home/u/repo/AGENTS.md`, and an earlier trigger loaded the target
- **THEN** a later touch under `apps/api` makes nothing for `/home/u/repo/apps/api/AGENTS.md`

#### Scenario: An already-seen import stays literal

- **WHEN** an instruction bundle already names `/repo/foo/doc.md`, and a later marker resolves to that canonical path
- **THEN** the system skips the later import
- **AND** its marker stays literal, and no second file block is added

#### Scenario: Two Machines can have the same canonical file path

- **WHEN** `devl` and `dev2` each supply a Machine instruction file at `/srv/machine/LLAME.md` in the same compaction epoch
- **THEN** each file loads once under its own canonical Machine locator

### Requirement: A Machine-path trigger loads the chain from the containing registered root

The directory chain MUST consider each directory on the Machine from the registered directory root that contains `D` down to `D`. It MUST include ancestors above a Workspace or repository boundary inside that root. It MUST NOT read above that root or enter siblings or children of `D`. If no registered directory root contains `D`, the load MUST NOT read any directory-chain file. The trigger MUST still consider the Machine instruction file.

#### Scenario: Entry loads the root and its ancestors

- **WHEN** `/home/u` is a registered root of `devl`, `enter_workspace("machine://devl/home/u/repo/apps/api")` succeeds, and `/home/u/repo/AGENTS.md` and `/home/u/repo/apps/api/AGENTS.md` exist on `devl`
- **THEN** one bundle carries `machine://devl/home/u/repo/AGENTS.md` then `machine://devl/home/u/repo/apps/api/AGENTS.md`

#### Scenario: File touch outside the Workspace still walks its ancestors

- **WHEN** a Chat bound to `machine://devl/home/u/repo` reads `/home/u/other/src/x.ts`, `/home/u` is a registered root, and `/home/u/other/AGENTS.md` exists
- **THEN** the bundle carries `machine://devl/home/u/other/AGENTS.md`
- **AND** that trigger does not load the files of the Workspace root again

#### Scenario: An import trigger walks from its resolved directory

- **WHEN** an admitted import resolves to `machine://devl/home/u/repo/apps/api/doc.md`, and `/home/u/repo/AGENTS.md` and `/home/u/repo/apps/api/AGENTS.md` exist
- **THEN** the import names `machine://devl/home/u/repo/apps/api` as `D` and loads the chain from the containing registered root down to `D`

#### Scenario: A host chain stops at the registered root

- **WHEN** the host Machine `devl` registers only `/home/u/repo`, `/home/u/AGENTS.md` exists, and the model enters `machine://devl/home/u/repo`
- **THEN** `/home/u/AGENTS.md` is not loaded

#### Scenario: A trigger outside a directory root loads only Machine guidance

- **WHEN** the model reads an exact file outside every registered directory root and the Machine instruction file passes the read and selection checks
- **THEN** the bundle contains the Machine instruction file and no directory-chain file for that trigger
