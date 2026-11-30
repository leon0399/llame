# Spec Delta

## ADDED Requirements

### Requirement: Machine status names directory roots and filesystem capacity

Machine REST responses and live records MUST use `directoryRoots` for registered directory roots and MUST exclude exact entries. They MUST use `facts.directoryFilesystems` for capacity per directory root. Each record MUST contain `directory` and nullable `totalBytes`. Public shapes MUST NOT contain the former `roots`, `rootDisks`, or per-record `root` fields.

#### Scenario: Exact entries do not appear as directory roots

- **WHEN** a Machine registers a directory root and an exact instruction file
- **THEN** the public directory lists MUST contain only the directory root
- **AND** the lists MUST NOT represent the exact file as a directory or a mount point

### Requirement: Machine status distinguishes directories from mount points

Each `directory` MUST identify the registered directory. Responses MUST NOT imply that each directory is a filesystem mount point. The Machine UI MUST label the directory list "Registered directory trees" and the capacity summary "Filesystem capacity". The UI MUST NOT add capacities across directory roots.

#### Scenario: Multiple directory roots share one filesystem

- **WHEN** two registered directory roots report the same filesystem capacity
- **THEN** `directoryRoots` MUST contain both directories
- **AND** `facts.directoryFilesystems` MUST contain one capacity record per directory
- **AND** the UI MUST show that capacity without addition

## MODIFIED Requirements

### Requirement: Registered roots bound every Machine address

The daemon MUST accept a path only if a registered directory root or an exact entry admits the path for that operation. The daemon MUST check the lexical path before any probe. It MUST also check the canonical path or its nearest ancestor that exists. The daemon MUST verify the path again after it opens it. For a refusal, it MUST return `path_not_registered` with the same text whether or not the path exists. Directory lists MUST hide link targets outside the roots. Roots bound addresses. They do not provide isolation.

#### Scenario: Path outside the roots is refused even when policy allows it

- **WHEN** hub permission policy allows `machine://devl/home/me/.ssh/id_ed25519` but neither a directory root nor an exact entry admits that path
- **THEN** `read` returns `path_not_registered` and the daemon opens no file

#### Scenario: Symbolic link escape is refused

- **WHEN** the model reads or creates a file through a symbolic link inside a directory root
- **AND** neither a directory root nor an exact entry admits the resolved target
- **THEN** the operation returns `path_not_registered`

#### Scenario: Refusal does not reveal existence

- **WHEN** the model reads an absent path and an existing path, and neither a directory root nor an exact entry admits either path
- **THEN** both return the identical `path_not_registered` result

### Requirement: Machine instruction files are discovered within the containing root

The hub MUST discover the instruction chain for each Machine target within a registered directory root, on the host Machine as well. The chain MUST start at the most specific registered directory root that contains the target and end at the target. Registration order MUST NOT change the selected root. The hub MUST read the chain through the Machine daemon. The chain MUST use Machine locators as labels. It MUST obey the order, bounds, and disclosure rules in `instruction-files`. Workspace entry, native file-tool targets, and admitted Machine prompt imports MUST start the load.

The hub MUST read the Machine instruction file at the reported path through the same audited `read` as the chain. The hub MUST place it before the chain. It MUST add no block if the path is absent, the file is empty or unusable, or `read` refuses it. It MUST continue the chain in each case. A direct read or mutation MUST obey the usual tool permission rules.

#### Scenario: Repository instructions apply on a Machine

- **WHEN** the model enters `machine://devl/home/me/shop` and `/home/me/shop/AGENTS.md` exists on `devl`
- **THEN** that file is loaded into the instruction chain

#### Scenario: Ancestors above the root are not read

- **WHEN** `/home/me/shop` is the registered root and `/home/me/AGENTS.md` exists on `devl`
- **THEN** `/home/me/AGENTS.md` is not loaded

#### Scenario: Overlapping roots select the most specific boundary

- **WHEN** `/home/u/**` and `/home/u/repo/**` are registered and a trigger targets `/home/u/repo/src/file.ts`
- **THEN** the chain starts at `/home/u/repo` regardless of registration order
- **AND** the chain does not load `/home/u/AGENTS.md`

#### Scenario: The Machine instruction file loads before the chain

- **WHEN** a trigger loads a chain on a Machine whose reported file passes the read and selection checks
- **THEN** the load carries that file before every chain file

#### Scenario: A target outside the chain can load Machine guidance

- **WHEN** the Run targets an exact path outside every directory root and the file is eligible for the load
- **THEN** the hub loads the Machine instruction file without a directory chain

#### Scenario: A missing Machine instruction file loads no block

- **WHEN** the reported path holds no file
- **THEN** the load carries only the chain and reports no error

#### Scenario: An allowed write updates the Machine instruction file

- **WHEN** a permission group allows the model to write the reported path and it does
- **THEN** the write succeeds and the first eligible load in a later epoch reads the new body

#### Scenario: A reject clause refuses the write

- **WHEN** a permission group rejects the reported path
- **THEN** the write fails with the recorded permission decision

### Requirement: Machine listings are addressable

A `read` of bare `machine://` MUST list each configured Machine, the host Machine included, on one line. Each line MUST give the name, whether the Machine is reachable, whether its daemon needs an update, its OS, and its architecture. A `read` of `machine://<name>` without a path MUST list the registered roots of that Machine as Machine locators. The list MUST distinguish the exact file entries from the directory roots. It MUST give a Machine locator for each entry. `machine://<name>/` MUST address the absolute path `/`. `edit` and `write` MUST reject the two listing forms without effect.

#### Scenario: Model discovers registered roots

- **WHEN** the model reads `machine://devl`
- **THEN** the result lists each registered root of `devl` as a `machine://devl/...` locator

#### Scenario: The Machine listing includes the host Machine

- **WHEN** the host Machine is `devl`, `gpu` is a remote Machine, and the model reads `machine://`
- **THEN** the result has one line for `devl` and one line for `gpu`
- **AND** each line gives the name, reachability, update state, OS, and architecture

#### Scenario: The Machine list distinguishes exact entries

- **WHEN** `devl` has an exact entry `/srv/notes.md` and the model reads `machine://devl`
- **THEN** the list gives `machine://devl/srv/notes.md` as an exact entry, not as a directory root
