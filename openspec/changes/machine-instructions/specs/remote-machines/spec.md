# Spec Delta

## MODIFIED Requirements

### Requirement: Machine instruction files are discovered within the containing root

The hub MUST discover the instruction-file chain of each Machine target, the host Machine included. The chain MUST start at the registered root that contains the target and end at the target. The hub MUST read the chain through the Machine daemon. The chain MUST keep the ordering, bounds, and disclosure of `instruction-files`, with Machine locators as labels. Entry, file-tool targets, and prompt imports MUST start the load on every Machine.

The hub MUST also load the Machine instruction file that the daemon serves. That file MUST render before every chain file of the same load. When the daemon serves no Machine instruction file, the hub MUST load only the chain.

#### Scenario: Repository instructions apply on a Machine

- **WHEN** the model enters `machine://devl/home/me/shop` and `/home/me/shop/AGENTS.md` exists on `devl`
- **THEN** that file is loaded into the instruction chain

#### Scenario: Ancestors above the root are not read

- **WHEN** `/home/me/shop` is the registered root and `/home/me/AGENTS.md` exists on `devl`
- **THEN** `/home/me/AGENTS.md` is not loaded

#### Scenario: The Machine instruction file loads before the chain

- **WHEN** a trigger loads a chain on a Machine whose daemon serves a Machine instruction file
- **THEN** the load carries that file before every chain file

#### Scenario: An older daemon loads no Machine instruction file

- **WHEN** the daemon main service does not serve the Machine instruction file
- **THEN** the load carries only the chain and reports no error
