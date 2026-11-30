# instruction-files Specification

## Purpose

Loads per-directory project instruction files (`LLAME.md`, `AGENTS.md`, `CLAUDE.md` and their override and local variants) into a Chat's model-visible context when a Workspace is entered or a native file tool touches a path, once per compaction epoch, through the context rail.

## Requirements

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

### Requirement: Each directory contributes at most one base file and one local file

For a directory `D`, the base candidate SHALL be the first existing regular file among `LLAME.override.md`, `LLAME.md`, `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.override.md`, and `CLAUDE.md`, in that order, and the local candidate SHALL be the first existing regular file among `LLAME.local.md`, `AGENTS.local.md`, and `CLAUDE.local.md`, in that order. The two selections SHALL be independent: a directory MAY contribute a base file, a local file, both, or neither. A name earlier in a chain SHALL replace, not merge with, every later name in the same chain and directory. A candidate whose final path component is a symbolic link SHALL be followed and its target loaded; a name that resolves to a non-regular file SHALL NOT be selected and the chain continues; an empty regular file SHALL be selected and contribute nothing, so it suppresses later names. When two selected candidates in one walk resolve to the same canonical file, the first in walk order SHALL be loaded under its own selected path and the later one SHALL contribute nothing. Filename comparison SHALL be exact and case-sensitive.

#### Scenario: LLAME.md replaces AGENTS.md

- **WHEN** a directory contains `LLAME.md` and `AGENTS.md`
- **THEN** only `LLAME.md` is loaded from that directory's base chain
- **AND** `AGENTS.md` is neither loaded nor named to the model

#### Scenario: Local file loads beside the base file

- **WHEN** a directory contains `AGENTS.md` and `CLAUDE.local.md` and no other candidate
- **THEN** both are loaded, `AGENTS.md` before `CLAUDE.local.md`

#### Scenario: Override precedes its base name

- **WHEN** a directory contains `AGENTS.override.md`, `AGENTS.md`, and `LLAME.md`
- **THEN** only `LLAME.md` is loaded, because it precedes both `AGENTS` names in the chain

#### Scenario: Symlinked candidate collapses to its target

- **WHEN** `/home/u/repo/apps/api/AGENTS.md` is a symbolic link to `/home/u/repo/AGENTS.md` and a touch under `apps/api` walks both directories
- **THEN** `/home/u/repo/AGENTS.md` is loaded once under its own path and `apps/api` contributes nothing

#### Scenario: Empty placeholder suppresses later names

- **WHEN** a directory contains an empty `LLAME.md` and a non-empty `AGENTS.md`
- **THEN** neither is loaded from that directory's base chain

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

### Requirement: Entry, native file tools, and accepted turns are the only triggers

A successful `enter_workspace` that establishes or switches the binding SHALL trigger a load for the canonical root, effective from the next model step of the same Run; a same-root re-entry SHALL NOT. Each native `read`, `edit`, or `write` whose `path` resolves to a local host filesystem path SHALL trigger a load for that path's directory, effective from the next model step, regardless of the call's own outcome and regardless of any read selector or representation suffix on the path; a denied call SHALL NOT trigger a load. Each native `read`, `edit`, or `write` whose `path` is a `kb://` locator SHALL trigger a load for the touched directory within that Space, effective from the next model step, under the Knowledge-locator requirement. `bash`, `knowledge_search`, `skill://`, `http://`, `https://`, and any other locator SHALL NOT trigger a load. A model-origin read or a prompt import whose target is itself a candidate file in its directory SHALL neither load that file nor mark it seen; other candidates in the chain are unaffected. An instruction import that is loaded SHALL trigger its own host or Knowledge directory chain in the same bundle, depth-first from its importer and sharing the epoch seen set. At each accepted user turn on a Chat with a live Workspace binding, after the attempt's binding re-check and not on a detaching attempt, accepted-turn preparation SHALL stage a load for the canonical root before the first model request when any file of that chain is not in effective context. The resulting accepted-turn bundle SHALL be stored on the triggering user message in the transaction that dispatches the attempt's first model request, and that request SHALL carry exactly the stored bundle; the bundle SHALL stay on the user message whatever the Run's outcome. A retry of the same Run SHALL keep every bundle an earlier attempt stored unchanged and in place, and SHALL derive its accepted-turn load again with every file a stored bundle names counted as seen, so it loads only files not yet seen, such as the chain of a root bound since the stored bundle, and SHALL store any resulting bundle after the stored items in its own dispatch transaction; a retry of a Run whose earlier attempts dispatched no model request SHALL prepare the load as a first attempt does. At that accepted turn, each admitted host-path or `kb://` prompt import recorded in the persisted `prompt-imports` item SHALL trigger a load for that path's directory regardless of Workspace binding and of its read outcome after admission. Prompt-import triggers SHALL be gated exactly like in-Run triggers: a host-path trigger needs `read` allowlisted and a native executor, and a `kb://` trigger needs `read` allowlisted and a Knowledge root; denied, missing, web, and `skill://` prompt imports SHALL NOT trigger a load. The persisted item SHALL record, for each attempted target, whether it was admitted and its resolved absolute host path or canonical `kb://` locator, so accepted-turn preparation rebuilds these triggers from the item. Effective context for that decision SHALL be the history the model will read: when a checkpoint is published before that first model request, the decision is made against the rebuilt effective history the checkpoint leaves, and a file that checkpoint absorbed counts as not seen. A Chat without a binding SHALL receive no accepted-turn load. That no-binding rule applies to the root load only; prompt-import triggers are an explicit exception and do not require a Workspace binding. All triggers pending at one model step, or at one accepted turn, SHALL be resolved together into at most one item, and a step whose every candidate is already seen SHALL produce no item.
A detaching attempt SHALL perform no new prompt imports and SHALL stage no prompt-import instruction triggers or accepted-turn bundle, and SHALL keep an accepted-turn bundle an earlier attempt of the Run stored unchanged and in place, replaying it as stored text without removing it; a non-detaching retry SHALL rebuild prompt-import triggers from the persisted resolved paths.

#### Scenario: A ranged read triggers like a plain read

- **WHEN** the model calls `read("apps/api/src/x.ts:40-80")` or `read("apps/api/README.md:outline")`
- **THEN** the trigger directory is `apps/api/src` or `apps/api` exactly as for the unselected path

#### Scenario: Edit triggers the nested chain

- **WHEN** the model calls `edit("apps/api/src/db/schema/x.ts")` on a Chat bound to this repository and no nested file has been loaded
- **THEN** the next model step carries one bundle with `apps/api/AGENTS.md` and `apps/api/src/db/AGENTS.md`
- **AND** the repository root file is not repeated when it is already in effective context

#### Scenario: Bash does not trigger

- **WHEN** the model calls `bash` with `cwd: "apps/api"` and no other tool
- **THEN** no instructions item is produced

#### Scenario: Reading an instruction file directly

- **WHEN** the model calls `read("/home/u/repo/AGENTS.md")`
- **THEN** that file is not loaded as an instructions item and is not marked seen
- **AND** a later `read("/home/u/repo/src/a.ts")` still loads `/home/u/repo/AGENTS.md`

#### Scenario: Accepted turn after compaction re-establishes the root chain

- **WHEN** a Chat bound to `/home/u/repo` publishes a checkpoint before a turn's first model request and its root chain was loaded only before that checkpoint
- **THEN** the root chain is staged before that first model request
- **AND** a Chat with no binding stages nothing

#### Scenario: Two touches in one step produce one bundle

- **WHEN** one model step reads `apps/api/a.ts` and `apps/web/b.ts`
- **THEN** the next step carries one bundle with the union of both chains in directory order, each file once

#### Scenario: An unbound Chat imports an absolute host file

- **WHEN** an unbound Chat's prompt imports an admitted absolute host file while `read` is allowlisted and a native executor is available, and that file's directory has an instruction chain
- **THEN** that directory's chain loads on that accepted turn
- **AND** no Workspace binding is required for the trigger

#### Scenario: An unbound Chat imports a Knowledge file without a native executor

- **WHEN** an unbound Chat's prompt imports an admitted `kb://` file while `read` is allowlisted and a Knowledge root is available but no native executor is available, and that file's Space directory has an instruction chain
- **THEN** that Space chain loads on that accepted turn
- **AND** no Workspace binding or native executor is required for the trigger

#### Scenario: An admitted prompt import triggers the accepted turn

- **WHEN** the persisted `prompt-imports` item for an accepted turn records admitted host and `kb://` imports whose instruction chains have not been seen, including one whose read fails after admission
- **THEN** accepted-turn preparation loads those chains in the same instructions bundle
- **AND** denied, missing, web, and `skill://` prompt imports add no instruction trigger

#### Scenario: A persisted prompt-imports item replays on a detaching retry

- **WHEN** an earlier attempt persisted a `prompt-imports` item and a retry detaches before prompt imports run
- **THEN** the item remains on the user message and replays unchanged as stored text, without being re-read or removed
- **AND** no new prompt imports occur and no prompt-import instruction triggers are staged

#### Scenario: The accepted-turn bundle is stored with the first model request

- **WHEN** a Chat bound to `/home/u/repo` accepts a turn whose root chain is not in effective context and the attempt dispatches its first model request
- **THEN** the root-chain bundle is on the triggering user message when that request is dispatched
- **AND** the bundle stays on the user message when the Run then fails, is cancelled, or expires

#### Scenario: A retry keeps the stored accepted-turn bundle and loads only unseen files

- **WHEN** an attempt stored an accepted-turn bundle naming `/home/u/repo/AGENTS.md`, dispatched its first model request, and failed, and a retry of the same Run starts
- **THEN** the retry's request carries the stored bundle unchanged and in place as stored text
- **AND** the retry's accepted-turn load produces no second item for `/home/u/repo/AGENTS.md`
- **AND** when the binding switched to `/home/u/other` before the retry, the retry stores one new bundle with only that root's unseen chain after the stored items

#### Scenario: A detaching retry keeps the stored accepted-turn bundle

- **WHEN** an earlier attempt stored an accepted-turn bundle and a retry detaches from the Workspace binding
- **THEN** the bundle remains on the user message and replays unchanged as stored text, without being re-read or removed
- **AND** the detaching retry stages no new accepted-turn load, as on any detaching attempt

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

### Requirement: Each candidate is read with system origin under the read permission group

Candidate existence and size SHALL be probed without a permission decision and without an audit event — on the native executor for a host-path candidate and through the Run owner's Knowledge resolver for a `kb://` candidate — and the probe SHALL reveal nothing to the model; only a candidate that exists and is then denied by the `read` group is disclosed, to the owner alone, through the audit event and, when the same step loads another file, the chip. Each existing candidate SHALL then be read through the native `read` tool with system origin `instructions`, evaluated by the `read` permission group under the Run's effective permission mode, and audited with the same `tool.requested`, `tool.started`, and `tool.completed` events as a model-origin read, carrying that origin; a file longer than one read result SHALL be read as consecutive bounded pages, each starting at the line after the last complete line collected, each page one audited read, until the file ends, the 32 KiB budget is reached, or a page returns no new line because one source line cannot fit a result, at which point collection stops and the file is cut there. An instruction import SHALL be read the same way, with system origin `instructions` and the same `read` group evaluation, paging, and audit behavior. When an import's canonical path differs from its resolved path, the system SHALL evaluate that canonical path and record and attach a derived `canonical` permission decision to the import's first page read call (the same derived-decision kind `enter_workspace` records); a rejection SHALL deny that call (requested/completed, no started) and the import. A bypass SHALL admit it and record the decision like every bypassed evaluation. A denied candidate SHALL be omitted from the bundle, SHALL NOT be named in the item text, and SHALL NOT be marked seen. A continuation page that starts past the end of the file ends collection; any other read that fails SHALL be omitted the same way. Loading SHALL NOT require `enter_workspace` and SHALL NOT depend on the `enter_workspace` group; it SHALL happen only when `read` is in `tools.allowed` and either a native executor is configured for a host-path trigger or a Knowledge root is configured for a `kb://` trigger. System-origin events SHALL NOT appear as assistant tool parts, whether observed live, reconstructed from the event log, or recovered after a worker restart.

#### Scenario: Reject rule excludes an ancestor file

- **WHEN** the `read` group rejects `AGENTS.md` under `/srv` and the model's allowed read of `/srv/app/src/x.ts` finds `/srv/AGENTS.md` and `/srv/app/AGENTS.md`
- **THEN** both candidates are denied, audited as denied reads with origin `instructions`, and absent from the model-visible bundle
- **AND** a later trigger for the same directory evaluates them again

#### Scenario: A long file is paged

- **WHEN** a 20 KiB `AGENTS.md` exceeds one read result
- **THEN** it is read in consecutive audited pages and rendered as one complete block

#### Scenario: An oversized line ends collection

- **WHEN** a file's third line alone exceeds one read result
- **THEN** the block carries the first two lines and a truncation line with the omitted byte count from the probed size

#### Scenario: System-origin reads leave no assistant tool part

- **WHEN** a Run loads instruction files and its transcript is later reconstructed from the event log
- **THEN** no `read` tool part with origin `instructions` appears on any assistant message

#### Scenario: Read not allowlisted

- **WHEN** `read` is absent from `tools.allowed`
- **THEN** no trigger loads any instruction file

#### Scenario: Missing candidates leave no audit trail

- **WHEN** a directory contains none of the nine candidate names
- **THEN** no `tool.requested` event is recorded for that directory

#### Scenario: Another owner cannot observe the audit events

- **WHEN** owner A's Chat loads instruction files
- **THEN** owner B cannot read the resulting tool activity or context items through any API
- **AND** the datastore enforces that isolation with the authenticated identity

#### Scenario: Canonical reject denies an import

- **WHEN** `/repo/AGENTS.md` imports `/repo/link.md`, the resolved path is allowed, and the `read` group rejects its canonical target `/outside/doc.md`
- **THEN** `/repo/link.md` is omitted and an `instructions`-origin denial is audited
- **AND** the owner's chip marks `/repo/link.md` as denied while its marker remains literal

#### Scenario: Canonical admission is bypassed for an import

- **WHEN** `/repo/AGENTS.md` imports `/repo/link.md`, its resolved path is allowed, its canonical target is `/outside/doc.md`, and permission mode bypasses evaluation
- **THEN** the import's first page read records a derived `canonical` decision as bypassed and admits the import
- **AND** the import is read without a permission denial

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

### Requirement: Owners see which files were loaded, truncated, or denied

The owner transcript SHALL show, on the message that carries an instructions item, a chip listing the loaded paths and marking truncated and denied ones from the item's private metadata. Imported paths SHALL appear nested under their importers, and denied imports SHALL be marked denied. Non-owners, public shares, transcript exports, and search projections SHALL expose neither the text nor the metadata.

#### Scenario: Denied file is visible to the owner only

- **WHEN** a bundle omitted `/srv/AGENTS.md` because the `read` group rejected it
- **THEN** the owner's chip marks `/srv/AGENTS.md` as denied
- **AND** the model-visible text does not mention it

#### Scenario: Public share hides instruction items

- **WHEN** a Chat carrying instructions items is shared publicly
- **THEN** the share response contains no instructions item text or metadata

#### Scenario: Owner chip nests imported files and marks denial

- **WHEN** a bundle loads `/repo/AGENTS.md`, imports `/repo/foo/doc.md`, and denies imported `/repo/private.md`
- **THEN** the owner's chip shows imported paths beneath their importer and marks `/repo/private.md` as denied
- **AND** a non-owner sees neither the chip metadata nor the denied path

### Requirement: Instruction bodies expand import markers

Each loaded instruction body SHALL expand markers as whole-file imports in its store. Host importers SHALL resolve relative targets from their directory and absolute targets; `~/` targets SHALL remain literal. Knowledge importers SHALL resolve only relative targets within their own Space; escaping targets SHALL remain literal. Import selectors SHALL NOT be interpreted. Schemed, cross-store, and admitted missing or admitted non-regular targets SHALL remain literal and SHALL load nothing.

#### Scenario: An import's directory chain loads before its own imports

- **WHEN** `/repo/AGENTS.md` contains `@foo/doc.md`, `/repo/foo/doc.md` contains `@AGENTS.md`, and `/repo/foo/AGENTS.md` exists
- **THEN** one instructions item carries `/repo/AGENTS.md`, `/repo/foo/doc.md`, and `/repo/foo/AGENTS.md` in that order
- **AND** `/repo/foo/AGENTS.md` is a chain file of `/repo/foo` with no `imported-by` attribute, and the `@AGENTS.md` marker in `foo/doc.md` remains literal and adds no second copy

#### Scenario: A directly imported instruction file is not duplicated

- **WHEN** `/repo/AGENTS.md` contains `@foo/AGENTS.md` and `/repo/foo/AGENTS.md` exists
- **THEN** `/repo/foo/AGENTS.md` is injected once after `/repo/AGENTS.md`, with `imported-by` naming `/repo/AGENTS.md`
- **AND** its directory-chain trigger does not add a duplicate block

#### Scenario: A Knowledge importer stays in its Space

- **WHEN** `kb://space/AGENTS.md` contains `@notes/doc.md`, and `kb://space/notes/doc.md` and `kb://other/notes/doc.md` both exist, but `kb://other` belongs to another owner
- **THEN** only `kb://space/notes/doc.md` is resolved and loaded
- **AND** no file outside `kb://space` is probed or loaded

#### Scenario: A host import of an HTTPS target stays literal

- **WHEN** host `/repo/AGENTS.md` contains `@https://example.test/guide.md`
- **THEN** the marker remains literal
- **AND** no web target is loaded or audited

#### Scenario: A host import of a Knowledge target stays literal

- **WHEN** host `/repo/AGENTS.md` contains `@kb://space/guide.md`
- **THEN** the marker remains literal
- **AND** no Knowledge target is loaded or audited

#### Scenario: A home-relative instruction import stays literal

- **WHEN** `/repo/AGENTS.md` contains `@~/prefs.md`
- **THEN** the marker remains literal
- **AND** no server-resolved home path reaches labels or metadata, no probe runs, and no audit event is recorded

#### Scenario: Instruction imports load whole files

- **WHEN** `/repo/AGENTS.md` contains `[doc](foo/doc.md:30-35 "import")` and only `/repo/foo/doc.md` exists
- **THEN** the target `foo/doc.md:30-35` names no file and the marker remains literal
- **AND** no read or audit event is recorded

### Requirement: Instruction import targets are admitted before probing

After resolving a host or `kb://` target, the `read` group SHALL silently pre-evaluate the target without recording, before any probe. A denied target SHALL use the normal audited `read` path without probing and SHALL be reported as denied/not imported whether or not it exists. Only an admitted target SHALL be probed; an admitted missing target SHALL remain literal with no audit. Bypass admits and probes.

#### Scenario: A rejected import target hides existence

- **WHEN** the silent `read` pre-evaluation rejects an import target, whether or not its host path or Knowledge resource exists
- **THEN** the normal audited `read` path records the denial without probing the filesystem and reports the marker as denied/not imported
- **AND** the marker remains literal and the owner sees the same denied outcome in either case

### Requirement: Instruction imports are bounded and cycle-safe

Instruction imports SHALL process targets in first-occurrence order, depth-first, for at most five hops from the nearest chain file. Imported chain files SHALL restart at hop zero. Targets in the epoch seen set by canonical host or logical `kb://` key, or in an expansion's in-progress set, SHALL be skipped. Missing, non-regular, repeated, cyclic, and sixth-hop targets stay literal and unaudited; denied or failed imports SHALL NOT be marked seen and SHALL be evaluated again by a later trigger.

#### Scenario: A sixth import hop remains literal

- **WHEN** `/repo/AGENTS.md` imports `a.md`, each of `a.md` through `d.md` imports the next file, and `e.md` imports `f.md`
- **THEN** `a.md` through `e.md` load as five imports
- **AND** `@f.md` remains literal in `e.md` with no sixth file loaded

#### Scenario: An imported chain restarts hops across directories

- **WHEN** `/repo/AGENTS.md` imports `foo/doc.md`; that loads chain file `/repo/foo/AGENTS.md`, which imports `bar/1.md`; `bar/1.md` imports `2.md`, `2.md` imports `3.md`, `3.md` imports `4.md`, `4.md` imports `5.md`, and `5.md` imports `6.md`
- **THEN** `bar/1.md` through `bar/5.md` load, five hops from the chain file
- **AND** the marker for `bar/6.md` stays literal

#### Scenario: A cycle loads each file once

- **WHEN** `/repo/a.md` imports `b.md` and `/repo/b.md` imports `a.md`
- **THEN** each imported file is loaded at most once
- **AND** the second marker remains literal with no second read or audit

#### Scenario: A missing allowed import remains literal without audit

- **WHEN** `/repo/AGENTS.md` contains `@missing.md`, the silent `read` pre-evaluation admits the resolved target, and no such file exists
- **THEN** the marker remains literal
- **AND** no read and no audit event is recorded for the missing target

### Requirement: A Machine-path trigger names one directory on its Machine

An entry trigger, and a native `read`, `edit`, or `write` whose `path` is on a Machine, MUST each name one directory `D` on that Machine. For an entry trigger, `D` MUST be the canonical Workspace root. For a file-tool trigger or an admitted import, `D` MUST be the projected path when it is an existing directory, or else its parent directory. A `kb://` trigger MUST follow the Knowledge-locator requirement.

#### Scenario: Reading a directory loads that directory's own chain

- **WHEN** the model reads the existing directory `apps/api` on a Chat bound to `machine://devl/home/u/repo`
- **THEN** `D` is `machine://devl/home/u/repo/apps/api`, so `/home/u/repo/apps/api/AGENTS.md` on `devl` is a candidate

#### Scenario: A prompt import of a directory loads that directory's own chain

- **WHEN** an admitted prompt import resolves to the existing directory `machine://devl/home/u/repo/apps/api` and `/home/u/repo/apps/api/AGENTS.md` exists on `devl`
- **THEN** the import names that directory itself as `D`

#### Scenario: Write into a directory that does not exist yet

- **WHEN** `write("/home/u/repo/apps/web/src/new.tsx")` on the current Machine `devl` targets a directory whose parent chain contains `/home/u/repo/apps/web/AGENTS.md`
- **THEN** that file is loaded from the next model step, whether or not the write succeeded, unless the call was denied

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
