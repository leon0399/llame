# Spec Delta

## MODIFIED Requirements

### Requirement: Registered roots bound every Machine address

A registered root MUST be a directory tree or a single file, as the daemon's configuration declares. The daemon MUST accept a path only when it lies within a directory root, or when it names a file root exactly. The daemon MUST check the lexical path before any probe. The daemon MUST check the canonical form of the path or its nearest existing ancestor, and re-verify after opening. A refusal MUST return `path_not_registered` with fixed text, whether or not the target exists. Listings MUST hide link targets outside the roots. Roots bound addressing only: they are not a security boundary.

#### Scenario: Path outside the roots is refused even when policy allows it

- **WHEN** hub permission policy allows `machine://devl/home/me/.ssh/id_ed25519` but no registered root contains that path
- **THEN** `read` returns `path_not_registered` and the daemon opens no file

#### Scenario: Symbolic link escape is refused

- **WHEN** a registered root contains a symbolic link pointing outside every registered root and the model reads or creates a file through it
- **THEN** the operation returns `path_not_registered`

#### Scenario: Refusal does not reveal existence

- **WHEN** the model reads an absent path and an existing path, both outside the roots
- **THEN** both return the identical `path_not_registered` result

#### Scenario: A file root admits its exact path

- **WHEN** a file root names `/home/me/notes.md` and the model reads and writes that locator
- **THEN** both calls pass the root check

#### Scenario: A path below a file root is refused

- **WHEN** the model reads `machine://devl/home/me/notes.md/extra`
- **THEN** `read` returns `path_not_registered` and the daemon opens no file

### Requirement: Machine instruction files are discovered within the containing root

The hub MUST discover the instruction-file chain of each Machine target, the host Machine included. The chain MUST start at the registered directory root that contains the target and end at the target. A file root MUST NOT anchor a chain. The hub MUST read the chain through the Machine daemon. The chain MUST keep the ordering, bounds, and disclosure of `instruction-files`, with Machine locators as labels. Entry, file-tool targets, and prompt imports MUST start the load on every Machine.

The hub MUST also load the Machine instruction file whose path the root list reports. That file MUST render before every chain file of the same load. The hub MUST load no block for a missing, empty, or non-regular file. When the root list reports no path, the hub MUST load only the chain. A write to that path MUST pass the permission group and the permission mode of that Machine, as any other path on it does.

#### Scenario: Repository instructions apply on a Machine

- **WHEN** the model enters `machine://devl/home/me/shop` and `/home/me/shop/AGENTS.md` exists
- **THEN** that file is loaded into the instruction chain

#### Scenario: Ancestors above the root are not read

- **WHEN** `/home/me/shop` is the registered root and `/home/me/AGENTS.md` exists on `devl`
- **THEN** `/home/me/AGENTS.md` is not loaded

#### Scenario: The Machine instruction file loads before the chain

- **WHEN** a trigger loads a chain on a Machine whose root list reports a file
- **THEN** the load carries that file before every chain file

#### Scenario: A file root never anchors a chain

- **WHEN** `/home/me/notes.md` is a file root and the model reads it
- **THEN** no instruction chain walks from it

#### Scenario: A missing Machine instruction file loads no block

- **WHEN** the reported path holds no file
- **THEN** the load carries only the chain and reports no error

#### Scenario: An allowed write updates the Machine instruction file

- **WHEN** a permission group allows the model to write the reported path and it does
- **THEN** the write succeeds and the next epoch loads the new body

#### Scenario: A reject clause refuses the write

- **WHEN** a permission group rejects the reported path
- **THEN** the write fails with the recorded permission decision

### Requirement: Machine listings are addressable

A `read` of bare `machine://` MUST list each configured Machine, the host Machine included, on one line. Each line MUST give the name, whether the Machine is reachable, whether its daemon needs an update, its OS, and its architecture. A `read` of `machine://<name>` without a path MUST list the registered directory roots of that Machine as Machine locators. That listing MUST also name each file root on its own line, the Machine instruction file included. `machine://<name>/` MUST address the absolute path `/`. `edit` and `write` MUST reject the two listing forms without effect.

#### Scenario: Model discovers registered roots

- **WHEN** the model reads `machine://devl`
- **THEN** the result lists each registered root of `devl` as a `machine://devl/...` locator

#### Scenario: The Machine listing includes the host Machine

- **WHEN** the host Machine is `devl`, `gpu` is a remote Machine, and the model reads `machine://`
- **THEN** the result has one line for `devl` and one line for `gpu`
- **AND** each line gives the name, reachability, update state, OS, and architecture

#### Scenario: The listing names file roots

- **WHEN** `devl` declares `/home/me/notes.md` as a file root and the model reads `machine://devl`
- **THEN** the listing names that path
