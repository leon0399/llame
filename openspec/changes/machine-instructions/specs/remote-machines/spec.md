# Spec Delta

## MODIFIED Requirements

### Requirement: Machine instruction files are discovered within the containing root

The hub MUST discover the instruction-file chain of each Machine target, the host Machine included. The chain MUST start at the registered root that contains the target and end at the target. The hub MUST read the chain through the Machine daemon. The chain MUST keep the ordering, bounds, and disclosure of `instruction-files`, with Machine locators as labels. Entry, file-tool targets, and prompt imports MUST start the load on every Machine.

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

#### Scenario: A missing Machine instruction file loads no block

- **WHEN** the reported path holds no file
- **THEN** the load carries only the chain and reports no error

#### Scenario: An allowed write updates the Machine instruction file

- **WHEN** a permission group allows the model to write the reported path and it does
- **THEN** the write succeeds and the next epoch loads the new body

#### Scenario: A reject clause refuses the write

- **WHEN** a permission group rejects the reported path
- **THEN** the write fails with the recorded permission decision
