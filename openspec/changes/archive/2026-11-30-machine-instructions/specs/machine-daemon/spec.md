# Spec Delta

## ADDED Requirements

### Requirement: One path list defines exact and recursive addresses

The daemon MUST read registered addresses from `paths`. Each entry MUST be an absolute path. A terminal `/**` MUST admit the directory and its descendants. An entry without that suffix MUST admit only its exact path. The daemon MUST NOT change the scope when the path is missing or its kind changes.

#### Scenario: A single list admits both scopes

- **WHEN** `paths` contains `/srv/work/**` and `/srv/notes.md`
- **THEN** the daemon admits `/srv/work` and `/srv/work/project` as directory addresses
- **AND** it admits `/srv/notes.md` as an exact file address
- **AND** it refuses `/srv/other.md` if no other entry admits that path

### Requirement: Migration preserves existing directory scope

The operator MUST manually replace old `roots` entries with recursive `paths` entries and preserve the limits. The daemon MUST refuse a configuration that still uses `roots`. The daemon MUST NOT convert legacy configuration or provide a migration command.

#### Scenario: Migration preserves directory access

- **WHEN** the operator migrates `roots = ["/srv/work"]`
- **THEN** the configuration contains `paths = ["/srv/work/**"]` instead
- **AND** the daemon admits the same directory tree

### Requirement: Exact entries admit file operations only

The daemon MUST use exact entries for file stat, read, edit, and write. An exact entry MUST admit creation if the parent exists. It MUST NOT admit creation of the parent. It MUST NOT admit a directory list, recursive search, Workspace entry, command working directory, or git operation.

#### Scenario: An allowed write creates a missing file

- **WHEN** `paths` contains `/srv/notes.md`, the parent exists, and the model uses `write` to create the file
- **THEN** the daemon creates the file at that path
- **AND** a later `read` returns its content

#### Scenario: A directory at an exact entry does not extend access

- **WHEN** a directory replaces an exact file and no directory root covers it
- **THEN** the daemon does not list that directory
- **AND** a read of a file inside it returns `path_not_registered`

### Requirement: A symbolic link does not extend exact scope

For a file operation through an exact entry, the daemon MUST check that an exact entry or a directory root also admits the resolved target. The daemon MUST NOT admit a target solely because a link points to it.

#### Scenario: A link to an unregistered target is refused

- **WHEN** an exact path is a symbolic link to an unregistered file
- **THEN** the daemon refuses a read or write through the link with `path_not_registered`

#### Scenario: An allowed edit preserves the link

- **WHEN** an exact path is a symbolic link to a regular file with its own exact entry and the model edits through the link
- **THEN** the daemon updates the target and the link stays in place

### Requirement: The daemon reports the scope of each address

The daemon MUST report effective file addresses and directory roots in its path-list response. Each entry MUST identify its scope. The daemon MUST report the selected absolute path for each exact entry, not its link target.

#### Scenario: A missing exact entry appears in the response

- **WHEN** the operator registers `/srv/notes.md` and that file does not exist
- **THEN** the daemon reports `/srv/notes.md` as an exact entry

### Requirement: The daemon adds the Machine instruction file by convention

The daemon MUST add `LLAME.md` beside `config.toml` as an exact entry if it can resolve the address. It MUST report that address as the Machine instruction file even if the file is missing. It MUST NOT require a setting or write the entry to the configuration file.

#### Scenario: The configuration directory determines the path

- **WHEN** the daemon uses `/srv/machine/config.toml` and that directory holds no `LLAME.md`
- **THEN** the path-list response reports `/srv/machine/LLAME.md` as an exact entry and the Machine instruction file path
- **AND** the list of directory roots does not change

#### Scenario: The convention does not register the configuration directory

- **WHEN** the configuration directory is outside every registered directory root and `config.toml` has no exact entry
- **THEN** a file operation on `config.toml` returns `path_not_registered`
- **AND** a directory list of the configuration directory returns `path_not_registered`

## MODIFIED Requirements

### Requirement: The bootstrap service never breaks

The daemon MUST serve `stead.machine.bootstrap.v1.BootstrapService.GetInfo`. The answer MUST carry the persistent instance id, release version, build id, main-service protocol version, kernel boot id, and daemon start time. It MUST also carry static facts and capabilities as open name and version strings. Static facts MUST include the OS, architecture, kernel release, CPU count, and memory size.

At each successful handshake, the installation MUST record those facts and their capture time. It MUST record the total disk of each registered directory root that `MachineService.ListPaths` reports. Exact entries MUST NOT contribute disk facts.

`llame-machine info` MUST print the instance id, release version, build id, and protocol version. `llame-machine --version` MUST print the release version. During alpha, capabilities MUST remain informational. The exact protocol-version match MUST decide which calls the installation can make. If a main-service method answers UNIMPLEMENTED, the installation MUST report update required. CI MUST refuse a bootstrap package break unless the change records a reviewed exception.

#### Scenario: Facts refresh at each handshake

- **WHEN** the operator adds memory to `devl` and the installation connects again
- **THEN** the Machines list shows the new memory size, each directory root's total disk, and that handshake's time

#### Scenario: An outdated daemon stays identifiable

- **WHEN** an installation connects to a daemon with another protocol version
- **THEN** `GetInfo` still answers with the daemon's instance id and protocol version

### Requirement: Refusals before work are status codes with a reason

If the daemon does not start a request, it MUST return a gRPC status and a `stead.machine.v1.ErrorDetail` with an `ErrorReason`. The reasons below omit the `ERROR_REASON_` prefix and use lowercase:

- `invalid_argument` with INVALID_ARGUMENT for a malformed request field.
- `path_not_registered` with PERMISSION_DENIED for a path that fails the address check.
- `job_limit` with RESOURCE_EXHAUSTED when the daemon reaches the running-job limit.
- `job_not_found` with NOT_FOUND for an unknown job or another owner's job.
- `job_running` with FAILED_PRECONDITION for a release request for a job that has not settled.

The daemon MUST use the same text for every path that fails the address check, whether or not the path exists. The daemon MUST return the outcome of work it starts in the response. When a service declares a typed failure, the daemon MUST return that failure in the response even if it does not start work. For example, `GitService` declares `invalid_input`.

#### Scenario: A path outside the roots is refused without revealing it

- **WHEN** a call names `/etc/passwd` on a Machine whose only root is `/srv/app`
- **THEN** the daemon answers PERMISSION_DENIED with reason `path_not_registered` and the fixed message
