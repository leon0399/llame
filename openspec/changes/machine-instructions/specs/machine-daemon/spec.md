# Spec Delta

## ADDED Requirements

### Requirement: The daemon selects its Machine instruction file

The daemon MUST resolve its Machine instruction file inside its own configuration directory. The file name MUST be `LLAME.md`. The daemon MUST resolve that directory as its configuration file resolves it. A candidate that symlink resolution does not turn into a regular file MUST NOT serve. The daemon MUST report absence for a missing or empty file.

#### Scenario: A missing file reports absence

- **WHEN** the configuration directory holds no `LLAME.md`
- **THEN** a request reports absence and no error

#### Scenario: A symlinked file serves its target

- **WHEN** `LLAME.md` is a symbolic link to a regular file
- **THEN** the daemon serves the target body and reports the canonical target path

#### Scenario: A directory named LLAME.md reports absence

- **WHEN** the path that `LLAME.md` names resolves to a directory
- **THEN** a request reports absence and serves no body

### Requirement: The daemon serves the Machine instruction file on its main service

The daemon MUST serve its Machine instruction file through its main service. The response MUST carry the canonical path, the file body, and the body size before any cut. The daemon MUST read the file per request, so an edit applies to the next load. The frozen bootstrap service MUST NOT change.

#### Scenario: A served file reports path, body, and size

- **WHEN** `LLAME.md` contains text
- **THEN** the response carries its canonical path, its body, and its size

#### Scenario: An edit applies to the next load

- **WHEN** the operator edits the file between two requests
- **THEN** the second response carries the new body
