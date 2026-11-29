# Spec Delta

## MODIFIED Requirements

### Requirement: Registered roots bound every Machine address

The daemon MUST accept a path only when a registered directory root contains it or the exact allowance for the Machine instruction file admits it. The daemon MUST check the lexical path before any probe. It MUST also check the canonical path or its nearest ancestor that exists. The daemon MUST verify the path again after it opens it. For a refusal, it MUST return `path_not_registered` with the same text whether or not the path exists. Directory lists MUST hide link targets outside the roots. Roots bound addresses. They do not provide isolation.

#### Scenario: Path outside the roots is refused even when policy allows it

- **WHEN** hub permission policy allows `machine://devl/home/me/.ssh/id_ed25519` but no registered root contains that path
- **THEN** `read` returns `path_not_registered` and the daemon opens no file

#### Scenario: Symbolic link escape is refused

- **WHEN** a registered root contains a symbolic link pointing outside every registered root and the model reads or creates a file through it
- **THEN** the operation returns `path_not_registered`

#### Scenario: Refusal does not reveal existence

- **WHEN** the model reads an absent path and an existing path, both outside the roots
- **THEN** both return the identical `path_not_registered` result

### Requirement: Machine instruction files are discovered within the containing root

The hub MUST discover the instruction chain for each Machine target, on the host Machine as well. The chain MUST start at the registered directory root that contains the target and end at the target. The hub MUST read the chain through the Machine daemon. The chain MUST use Machine locators as labels. It MUST obey the order, bounds, and disclosure rules in `instruction-files`. Workspace entry, native file-tool targets, and admitted Machine prompt imports MUST start the load.

The hub MUST read the Machine instruction file at the reported path through the same audited `read` as the chain. The hub MUST place it before the chain. It MUST add no block if the path is absent, the file is empty or unusable, or `read` refuses it. It MUST continue the chain in each case. A direct read or mutation MUST obey the usual tool permission rules.

#### Scenario: Repository instructions apply on a Machine

- **WHEN** the model enters `machine://devl/home/me/shop` and `/home/me/shop/AGENTS.md` exists on `devl`
- **THEN** that file is loaded into the instruction chain

#### Scenario: Ancestors above the root are not read

- **WHEN** `/home/me/shop` is the registered root and `/home/me/AGENTS.md` exists on `devl`
- **THEN** `/home/me/AGENTS.md` is not loaded

#### Scenario: The Machine instruction file loads before the chain

- **WHEN** a trigger loads a chain on a Machine whose reported file passes the read and selection checks
- **THEN** the load carries that file before every chain file

#### Scenario: A target outside the chain can load Machine guidance

- **WHEN** the Run targets the exact path outside every directory root and the file is eligible for the load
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
