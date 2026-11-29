# Spec Delta

## ADDED Requirements

### Requirement: File roots admit one path each

The daemon configuration MUST accept single files beside directory roots. A file root MUST name one absolute path, existing or not. The file service MUST admit that exact path for every call class. The daemon MUST refuse every other path beside or below it as a path outside every root. The daemon MUST NOT create a parent directory of a file root. A write through a file root MUST rename over the resolved target, so a symbolic link survives it. The daemon MUST report every file root in its root-list response.

#### Scenario: A read and a write pass through a file root

- **WHEN** a file root names `/home/me/notes.md` and the model reads and writes that locator
- **THEN** both calls pass the root check and serve that file

#### Scenario: An absent file root is writable when its parent exists

- **WHEN** a file root names a missing path whose parent exists
- **THEN** a write creates the file there

#### Scenario: A path below a file root is refused

- **WHEN** the model reads `/home/me/notes.md/inner.txt`
- **THEN** the read fails with the same refusal as a path outside every root

#### Scenario: A write through a symbolic link keeps the link

- **WHEN** a file root is a symbolic link to a regular file and the model writes it
- **THEN** the write updates the target and the link still names that target

#### Scenario: The parent of a file root is not created

- **WHEN** a file root names a missing path whose parent does not exist
- **THEN** the write fails without creating any directory

#### Scenario: The root-list response carries the file roots

- **WHEN** the daemon serves a configured file root
- **THEN** the root-list response names its configured path as a file root

### Requirement: The daemon reports its Machine instruction file path

The daemon MUST resolve its Machine instruction file path inside its own configuration directory. The file name MUST be `LLAME.md`. The daemon MUST resolve that directory as its configuration file resolves it. The daemon MUST report the selected path in its root-list response. The daemon MUST report no path when it cannot resolve that directory.

#### Scenario: A missing file still names its path

- **WHEN** the configuration directory holds no `LLAME.md`
- **THEN** the root-list response carries the selected path
- **AND** a read of that path reports it as absent

#### Scenario: A symlinked file names its selected path

- **WHEN** `LLAME.md` is a symbolic link to a regular file
- **THEN** the root-list response carries the selected path, not the link target
- **AND** a read of that path returns the target body

#### Scenario: A directory named LLAME.md names its path

- **WHEN** the path that `LLAME.md` names resolves to a directory
- **THEN** the root-list response carries the selected path
- **AND** a read of that path returns a listing

### Requirement: The daemon seeds its Machine instruction file as a file root

The daemon MUST admit its Machine instruction file path as a configured file root is admitted. The daemon MUST seed that one path of its configuration directory and no other. The daemon MUST report the seeded path as a file root after every configured file root.

#### Scenario: The seeded path serves reads and writes

- **WHEN** the model reads and writes the Machine locator of the seeded path
- **THEN** both calls behave as calls to a configured file root

#### Scenario: The rest of the configuration directory stays refused

- **WHEN** the model reads another path in that directory
- **THEN** the read fails with the same refusal as a path outside every root

#### Scenario: The files listing carries the seeded path last

- **WHEN** the daemon serves configured file roots and its own instruction file
- **THEN** the root-list response lists every file root and carries the seeded path last
