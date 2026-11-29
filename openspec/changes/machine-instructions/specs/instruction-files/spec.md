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

### Requirement: A bundle is one persisted-literal notice with bounded file bodies

Each model step, or accepted turn, whose pending triggers load at least one file MUST produce exactly one rail-resident `instructions` item with form `notice`. The item MUST render from a packaged template.

The item MUST name each loaded file in one `<file path="…">` block. The `path` MUST be the identifier at which the walk selected the candidate. For a host-path candidate it is the absolute host path. For a Knowledge candidate it is the logical `kb://` locator. For a Machine instruction file it is the Machine locator.

The item MUST order the blocks as follows. The Machine instruction files MUST render before the directory chain files. Host-path candidates MUST render next, in directory order from broadest to most specific. Knowledge candidates MUST render after every host-path candidate. Within one directory, the base file MUST render before the local file.

An imported block MUST follow its importer. Every block loaded through that importer's earlier markers MUST follow it. The chain files that the importer's own directory trigger newly loads MUST follow them. The blocks its own markers import MUST follow them, depth-first in marker order. Each imported block MUST carry an `imported-by="…"` attribute that names its immediate importer.

The payload MUST record each file's canonical path, or its logical locator for a Knowledge candidate, as its seen key. The payload MUST record each imported file's importer.

The item MUST state once that each file applies to work under its own directory. It MUST state that an imported file applies wherever its importer applies. It MUST state that a deeper file takes precedence over a broader one where they conflict. The item MUST carry the precedence statement `context-injection` requires for third-party content.

If the item includes a Machine instruction file, it MUST state that the file applies to work anywhere on its Machine. It MUST name every owner whose Run works on that Machine as the file's audience. It MUST state that the file ranks below the owner's requests. The precedence statement MUST also cover Machine content.

Each file body MUST be neutralized with the reserved-delimiter rules before rendering. Each file body, including every imported file body, larger than 32 KiB MUST be cut at 32 KiB on a UTF-8 character boundary. One line after the cut MUST name the path and the number of bytes omitted, taken from the probed size. There MUST be no aggregate cap per item.

The item MUST NOT name denied or missing candidates. It MUST NOT include line-number prefixes. Its metadata MUST record the loaded, truncated, and denied paths privately for owner display. Replay MUST use only the stored text.

#### Scenario: The Machine instruction file renders first

- **WHEN** one step loads a Machine instruction file and two chain files
- **THEN** the item renders the Machine file's block before every other block
- **AND** the scope and precedence statements appear once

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
- **THEN** the item renders `/repo/AGENTS.md`, `/repo/foo/doc.md`, and `/repo/bar/check.md` in depth-first order
- **AND** each imported block carries an `imported-by` attribute naming its immediate importer

#### Scenario: Imported bodies use individual caps

- **WHEN** an imported file exceeds 32 KiB and no aggregate item limit is configured
- **THEN** that imported block is truncated at 32 KiB with its own omitted-byte notice
- **AND** other imported files remain eligible for their own per-file cap
