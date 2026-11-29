# Spec Delta

## ADDED Requirements

### Requirement: The daemon reports the Machine instruction file path

The daemon MUST select `LLAME.md` in the directory it uses for `config.toml`. The daemon MUST report the absolute path in its root-list response even if the file is missing. The daemon MUST omit the path if it cannot resolve the address. The daemon MUST NOT report the target of a symbolic link at that path. The daemon MUST NOT add the path to the list of directory roots.

#### Scenario: The configuration directory determines the path

- **WHEN** the daemon uses `/srv/machine/config.toml` and that directory holds no `LLAME.md`
- **THEN** the root-list response reports `/srv/machine/LLAME.md` as the Machine instruction file path
- **AND** the list of directory roots does not change

### Requirement: The daemon admits the exact path for file operations

The daemon MUST admit only the exact Machine instruction file path for file stat, read, edit, and write outside the directory roots. The daemon MUST admit a write that creates the file if its parent exists. The daemon MUST NOT create the parent directory through this allowance. The daemon MUST NOT treat the path as a directory root.

#### Scenario: An allowed write creates the file

- **WHEN** the parent exists and the model uses `write` to create the missing file
- **THEN** the daemon creates the file at the selected path
- **AND** a later `read` returns its content

#### Scenario: The allowance does not expose the configuration directory

- **WHEN** the configuration directory is outside every directory root
- **THEN** a file operation on its `config.toml` returns `path_not_registered`
- **AND** a directory list of the configuration directory returns `path_not_registered`

#### Scenario: A directory at the exact path does not extend access

- **WHEN** a directory named `LLAME.md` exists outside every directory root
- **THEN** the daemon does not list that directory through the allowance
- **AND** a read of a file inside it returns `path_not_registered`

### Requirement: A symbolic link does not extend the exact allowance

The daemon MUST refuse a symbolic link at the Machine instruction file path if its target is outside every directory root. For an admitted link, the daemon MUST use the existing read and mutation behavior for the resolved target.

#### Scenario: A link to an unregistered target is refused

- **WHEN** `LLAME.md` is a symbolic link to a file outside every directory root
- **THEN** the daemon refuses a read or write through the link with `path_not_registered`

#### Scenario: An allowed edit preserves the link

- **WHEN** `LLAME.md` is a symbolic link to a regular file in a directory root and the model edits it
- **THEN** the daemon updates the target and the link stays in place

## MODIFIED Requirements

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
