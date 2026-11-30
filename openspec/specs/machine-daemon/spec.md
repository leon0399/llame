# machine-daemon Specification

## Purpose

The Machine daemon provides a private local service for installation connections, files, commands, and jobs.

## Requirements

### Requirement: One path list defines exact and recursive addresses

The daemon MUST read registered addresses from `paths`. Each entry MUST be an absolute path. A terminal `/**` MUST admit the directory and its descendants. An entry without that suffix MUST admit only its exact path. The daemon MUST NOT change the scope when the path is missing or its kind changes.

#### Scenario: A single list admits both scopes

- **WHEN** `paths` contains `/srv/work/**` and `/srv/notes.md`
- **THEN** the daemon admits `/srv/work` and `/srv/work/project` as directory addresses
- **AND** it admits `/srv/notes.md` as an exact file address
- **AND** it refuses `/srv/other.md` if no other entry admits that path

### Requirement: Migration preserves existing directory scope

A migration command MUST translate old `roots` entries to recursive `paths` entries. The command MUST preserve the limits and replace the file atomically. The daemon MUST refuse a configuration that still uses `roots`. The diagnostic MUST name the migration command.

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

### Requirement: A connection attaches to the running daemon or starts it

Every connection to a Machine MUST first run `llame-machine attach --print-socket`.
The command MUST start the daemon of its OS account when no daemon holds the
daemon lock, wait for its socket, and print that socket's absolute path. The
installation MUST connect to that Unix socket directly for the host Machine,
or through an SSH Unix-socket forward for another Machine.

#### Scenario: The first attach starts the daemon

- **WHEN** no daemon runs for the account and `attach --print-socket` starts
- **THEN** the command starts one daemon, waits for its socket, and prints its path

#### Scenario: A second attach reaches the same daemon

- **WHEN** a daemon runs and a second `attach --print-socket` starts with the same configuration directory
- **THEN** the command prints that daemon's socket path and no second daemon starts

#### Scenario: A stale socket is replaced

- **WHEN** the socket file exists but no process holds the daemon lock
- **THEN** the new daemon removes the socket file and binds a new one

### Requirement: The daemon state is private to its OS account

The daemon MUST keep its socket, its lock, and its job directories under
`LLAME_MACHINE_STATE_DIR` when that nonempty operator override is set.
Otherwise it MUST use `$XDG_STATE_HOME/llame-machine`, or
`~/.local/state/llame-machine` when that variable is unset. The directory
MUST have mode 0700. One daemon MUST serve one OS account, and installations
that share a box MUST use separate accounts.

#### Scenario: The state directory is private

- **WHEN** the daemon starts
- **THEN** its state directory has mode 0700 and its socket has mode 0600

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

### Requirement: The main service matches the protocol version exactly

During alpha the installation MUST accept a daemon only when `GetInfo`
reports exactly the protocol version in `packages/machine-protocol/proto/protocol.json`.
Every change to the `stead.machine.v1` package MUST increase that version.

#### Scenario: A daemon with another version is refused new work

- **WHEN** `GetInfo` reports a protocol version that differs from the installation's
- **THEN** the installation reports the Machine as update required and sends it no main-service call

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

### Requirement: Mutating calls carry an idempotency key

Every mutating call except an MCP session MUST carry an installation-drawn
`request_id`, or `job_id` for `JobService.CreateJob`. The daemon MUST retain completed results in
an in-memory cache bounded by ten minutes or 4,096 keys. A resend while its key
is retained MUST return the first result without repeating the effect; a
running key MUST wait for its first result. This is not a minimum replay
window. The installation MUST NOT resend a mutation with an unknown outcome
unless it proves that no effect happened. Otherwise it MUST report
`outcome_unknown` under the durable native effect fence.

#### Scenario: A resent edit returns the first result

- **WHEN** an edit ran and a request with its retained key reaches the daemon again
- **THEN** the daemon returns the first result and the file holds one edit

### Requirement: Every command runs as a daemon job

The daemon MUST run every command as a job with a job id that the installation
draws. A start with a known job id MUST return the existing job. The daemon
MUST NOT decide whether a command is foreground or background.

#### Scenario: A resent start runs the command once

- **WHEN** the installation sends two starts with the same job id
- **THEN** the command runs once and both answers name the same job

### Requirement: A daemon job carries its owner's tag

`JobService.CreateJob` MUST record the opaque owner tag supplied by the
installation. `GetJob`, `ReadOutput`, `CancelJob`, and `DeleteJob` MUST require
that tag to match. An unknown job id and an id belonging to another owner
MUST both answer NOT_FOUND with reason `job_not_found`.

`ListJobs` and `WatchJobs` are daemon-wide administrative operations for the
installation's reconciler. Their records MUST carry owner tags. The
installation MUST NOT expose that administrative list directly to an owner or
model. Every model-facing or owner-facing job operation MUST first resolve an
owner-scoped persisted Chat job and use its recorded daemon job id and tag.

#### Scenario: Another owner's daemon job is not found

- **WHEN** a read or stop names a job id with another owner's tag
- **THEN** the daemon answers NOT_FOUND with reason `job_not_found` and the job does not change

#### Scenario: Administrative reconciliation does not authorize a model read

- **WHEN** the reconciler observes a daemon job with an owner tag
- **THEN** it resolves the matching persisted binding under that owner's datastore identity
- **AND** a Run of another owner cannot use that record to read or stop the job

### Requirement: Job records live in per-job directories

Each job MUST have a directory under `jobs/` that holds its start record, one
file per output stream, and a status record written at settlement. Output
MUST be readable by byte offset while the job runs and after it settles. The
daemon MUST delete a job directory only when the installation releases a
settled job.

#### Scenario: Output is read by offset

- **WHEN** a job wrote 10 bytes and the installation reads from offset 4
- **THEN** the daemon returns the last 6 bytes

### Requirement: A restarted daemon reports unfinished jobs as lost

At start the daemon MUST settle every job directory that has no status record
as `lost`, with the cause `daemon_restarted`, or `machine_rebooted` when the
stored boot id differs. The output of such a job MUST stay readable.

#### Scenario: A job of a crashed daemon is lost

- **WHEN** the daemon stops while a job runs and a new daemon starts
- **THEN** the job is `lost` with cause `daemon_restarted` and its partial output is readable

### Requirement: An unproved stop settles a job as lost

`JobService.CancelJob` and the end of a job's lifetime MUST kill the job's
process group and prove within a bounded stop budget that the group is empty.
When the proof succeeds, the job MUST settle `cancelled` or `timed_out`. When
it fails, the job MUST settle `lost` with the cause `cancel_unproved`, and the
daemon MUST NOT report the process group as stopped. A settled job, including
such a `lost` job, MUST NOT count toward the running-job limit.

#### Scenario: A stop that cannot be proved is lost

- **WHEN** `CancelJob` kills a job's group and a process of that group survives the stop budget
- **THEN** the job settles `lost` with cause `cancel_unproved`
- **AND** the job no longer counts toward the running-job limit

### Requirement: The job stream starts with a snapshot

`JobService.WatchJobs` MUST send every job the daemon knows, each with its
opaque owner tag, then a snapshot marker, then one full job record for each
later change, for as long as the connection lasts. The installation MUST
resolve each record through its owner-scoped persisted job binding before
reading output, settling the row, or releasing the daemon job.

#### Scenario: A reconnecting installation catches up

- **WHEN** a job settled while no connection was open and the installation opens `JobService.WatchJobs`
- **THEN** the snapshot carries the settled job

### Requirement: A Machine owns its capacity limits

The Machine MUST read its running-job limit and its per-stream output ceiling
from `config.toml`, with defaults of 32 running jobs and 64 MiB. At the output
ceiling the daemon MUST stop recording the stream, mark the job truncated, and
keep the process running.
The running-job limit MUST count jobs the current daemon records as running.
A `lost` outcome MUST NOT claim that an earlier process group stopped; after
a daemon crash, surviving groups remain outside that count and require
inspection of the environment. This limit is not an OS process quota.

#### Scenario: The running-job limit refuses a new job

- **WHEN** 32 jobs run and a start arrives
- **THEN** the daemon answers RESOURCE_EXHAUSTED with reason `job_limit`

### Requirement: An outdated daemon is replaced when it runs no job

`attach` MUST compare the running daemon's build id with its own. When they
differ and no job runs, `attach` MUST stop the running daemon and start its
own binary. When jobs run, the running daemon MUST keep serving.
Replacement ends the old daemon's open calls. A mutation whose result is lost
MUST settle as `outcome_unknown` under the native effect fence and MUST NOT be
sent again. An affected MCP session MUST close; a later call may open a new
session. Draining other open calls before replacement is outside this change.

#### Scenario: A rebuilt binary applies on the next attach

- **WHEN** the binary changed and the running daemon has no job
- **THEN** the next attach serves from a daemon that reports the new build id

### Requirement: The daemon reports host paths

Results MUST name absolute host paths and carry raw git standard error. The
installation MUST render Machine locators from them.

#### Scenario: A read result names the host path

- **WHEN** the installation reads `/srv/app/a.txt`
- **THEN** the result path is `/srv/app/a.txt` and the installation shows `machine://box/srv/app/a.txt`
