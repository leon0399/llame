# Spec Delta

## ADDED Requirements

### Requirement: The daemon selects its Machine instruction file

The daemon MUST resolve its Machine instruction file inside its own configuration directory. The file name MUST be `LLAME.md`. The daemon MUST resolve that directory as its configuration file resolves it. The daemon MUST NOT select a candidate that symlink resolution does not turn into a regular file. The daemon MUST select no file when the candidate is missing or empty.

#### Scenario: A missing file selects nothing

- **WHEN** the configuration directory holds no `LLAME.md`
- **THEN** the root-list response carries no file path

#### Scenario: A symlinked file serves its target

- **WHEN** `LLAME.md` is a symbolic link to a regular file
- **THEN** the root-list response carries the canonical target path
- **AND** a read of that path returns the target body

#### Scenario: A directory named LLAME.md selects nothing

- **WHEN** the path that `LLAME.md` names resolves to a directory
- **THEN** the root-list response carries no file path

### Requirement: The daemon admits its Machine instruction file to reads

The daemon MUST admit its selected Machine instruction file to reads through its file service. The file service MUST serve that one path as it serves a path under a registered root. The daemon MUST NOT admit any other path of its configuration directory. The daemon MUST refuse every write to that path. The daemon MUST report the admitted path in its root-list response, and report no path when the file is absent.

#### Scenario: A read of the admitted path returns the body

- **WHEN** the model reads the Machine locator of the admitted path
- **THEN** the read returns the body and names the host path, as a read under a root does

#### Scenario: The rest of the configuration directory stays refused

- **WHEN** the model reads another path in that directory
- **THEN** the read fails with the same refusal as a path outside every root

#### Scenario: A write to the admitted path is refused

- **WHEN** the model writes to the admitted path
- **THEN** the write fails with the same refusal as a path outside every root

#### Scenario: The root list reports the admitted path

- **WHEN** the daemon selects a Machine instruction file
- **THEN** the root-list response carries its canonical path
- **AND** the response carries no path when the file is absent
