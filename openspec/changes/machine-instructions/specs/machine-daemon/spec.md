# Spec Delta

## ADDED Requirements

### Requirement: The daemon reports its Machine instruction file path

The daemon MUST resolve its Machine instruction file path inside its own configuration directory. The file name MUST be `LLAME.md`. The daemon MUST resolve that directory as its configuration file resolves it. The daemon MUST report that path in its root-list response. The daemon MUST report no path when it cannot resolve that directory.

#### Scenario: A missing file still names its path

- **WHEN** the configuration directory holds no `LLAME.md`
- **THEN** the root-list response carries the selected path
- **AND** a read of that path reports it as absent

#### Scenario: A symlinked file names the selected path

- **WHEN** `LLAME.md` is a symbolic link to a regular file
- **THEN** the root-list response carries the selected path
- **AND** a read of that path returns the target body

#### Scenario: A directory named LLAME.md names its path

- **WHEN** the path that `LLAME.md` names resolves to a directory
- **THEN** the root-list response carries the selected path
- **AND** a read of that path returns a listing

### Requirement: The daemon admits its Machine instruction file path

The daemon MUST admit its Machine instruction file path to its file service. The file service MUST serve that path as it serves a path under a registered root. The daemon MUST admit a creation at that path. The daemon MUST NOT admit any other path of its configuration directory. The daemon MUST NOT widen a registered root for that path.

#### Scenario: A read of the admitted path returns the body

- **WHEN** the model reads the Machine locator of the admitted path
- **THEN** the read returns the body and names the host path, as a read under a root does

#### Scenario: A write through the admitted path creates the file

- **WHEN** the file is absent and the model writes the admitted path
- **THEN** the write creates the file
- **AND** a later read of that path returns the new body

#### Scenario: A write keeps a symbolic link

- **WHEN** the admitted path is a symbolic link to a regular file
- **THEN** the write updates the target
- **AND** the link still names that target

#### Scenario: The rest of the configuration directory stays refused

- **WHEN** the model reads another path in that directory
- **THEN** the read fails with the same refusal as a path outside every root

#### Scenario: The configuration directory cannot be listed

- **WHEN** the model lists the configuration directory
- **THEN** the listing fails with the same refusal as a path outside every root
