---
summary: "Configuring Machines: the host entry, SSH routes, the stead-machine daemon, registered paths, permissions, and threats"
read_when:
  - you are moving the host from tools.nativeExecutorId to machines.local
  - you are adding a remote Machine that Runs reach over SSH
  - you are deciding which Machine paths a permission policy admits
  - you need to diagnose a Machine reported offline
behavior:
  - ../reference/locators/machine.md
  - ../reference/tools/read.md
  - ../reference/tools/edit.md
  - ../reference/tools/write.md
  - ../reference/tools/bash.md
  - ../reference/tools/enter-workspace.md
  - ../reference/tools/exit-workspace.md
  - ../reference/instruction-files.md
---

# Machines

**Experimental.** A Machine is a computer a Run reaches through the
`stead-machine` daemon. The host Machine is the entry named by `machines.local`,
and this process reaches it through a daemon child. Every other Machine is a
remote box reached over SSH. A Machine's files, shell, Workspace instructions,
skills, and Workspace MCP servers are addressed as
`machine://<name><absolute path>`, and the host Machine is no exception. The hub
keeps the Run loop, provider credentials, and the native effect fence; the
daemon runs on the Machine. The behavior contract is the
[remote-machines spec](../../../openspec/specs/remote-machines/spec.md).

`machines.local` is the only host identity. `tools.nativeExecutorId` no longer
exists, and a configuration that sets it fails startup. Machines are
operator-wide: every user whose Run is offered a native tool and passes
`tools.permissions` can address them.

## Configure

The smallest configuration names the host entry and reuses the worker user's own
SSH setup for every other Machine:

```jsonc
{
  "machines": {
    // This process's own entry. Another Machine needs a destination.
    "local": "host",
    // The Machine an unbound Chat uses. Set the same value on every worker.
    "default": "host",
    "hosts": {
      "host": {}, // this computer, reached as a child
      "devl": { "destination": "box" }, // an alias from ~/.ssh/config
      "gpu": { "destination": "me@gpu.lan:2222" },
    },
  },
}
```

`local` and `default` each take a Machine name or one whole-value `{env:...}`
token, resolved once at startup. An entry without a `destination` is reachable
only where it is the `local` entry. Startup fails, naming the field, in these
cases. A missing `machines.default` is not one of them: the native tools (`read`,
`edit`, `write`, `grep`, `bash`, `enter_workspace`, `exit_workspace`, `stop`) are
then not offered.

- `tools.nativeExecutorId` is present. The message names `machines.local` as its
  replacement.
- `machines.local` or `machines.default` names no entry in `hosts`.
- `machines.default` is not this process's `machines.local` and has no
  `destination`.
- A regex clause on a path parameter begins with `^/`. The message names the
  group, the list, and the clause index.

A `{env:...}` token lets two workers resolve different defaults. Stead cannot
detect that divergence, and each attempt's Workspace snapshot names the Machine
it used. Configure one `machines.default` on every worker.

Without `ssh`, host keys are checked against the worker user's
`~/.ssh/known_hosts` and `~/.ssh/config` is included, so existing aliases,
bastions, and keys work as they do in your terminal. The `machines.ssh` block
applies only to entries with a `destination`; the host child never uses SSH.
Checking stays strict:
every hop, jump hosts included, must already be in that file (connect once by
hand, or `ssh-keyscan` and verify), and nothing is learned on first use.
Override any of the three files:

```jsonc
{
  "machines": {
    "ssh": {
      // Default ~/.ssh/known_hosts. Every hop's host key must be here.
      "knownHostsFile": "/etc/stead/machine_known_hosts",
      // Optional dedicated Stead key, offered before the included config's keys.
      "identityFile": "/etc/stead/machine_ed25519",
      // Default ~/.ssh/config.
      "configFile": "/etc/stead/ssh_config",
    },
    "hosts": { "devl": { "destination": "box" } },
  },
}
```

A name matches `[a-z0-9-]{1,63}`. A destination is an alias from the included
SSH configuration or `[user@]host[:port]`; interpolation and option-shaped
values fail startup. Relative files resolve from the config file, and `~/` from
the Stead process user's home. Every API and worker process needs an `ssh`
client, the pinned file, and whatever the included configuration references.

## How the hub connects

### The host Machine

The API starts a daemon child with `shell: false`. Set `STEAD_MACHINE_COMMAND`
to override its executable and arguments. Otherwise the API uses the Rust daemon
binary for the current platform from `apps/machine/dist/<target>/stead-machine`;
`STEAD_MACHINE_BIN_DIR` overrides that distribution directory. The API discovers
the daemon socket with `attach --print-socket`, then connects to its Unix socket.
Development uses the same static binary; build it with
`pnpm --filter machine build`.

The daemon receives an allowlisted environment containing OS identity, locale,
and its configuration and state directory settings. API and Sentry credentials
are not passed to it. This is an environment boundary only: the daemon runs as
the worker's OS user with that user's file access. A `{path:...}` interpolation
in a host Workspace `.mcp.json` can therefore read any file that user can read,
including credential files and `.env.local`. See
[Workspace MCP](mcp-tools.md#interpolation-and-redaction). Use a wrapper that
starts the daemon as a separate OS user when Workspaces must not share the
worker's file access.

Exit status 78 reports `machine_identity_mismatch`. Any other discovery
failure reports `unreachable`; the next call starts a new daemon connection.
Before requesting paths or limits, the API checks protocol compatibility and
admits the daemon identity. A worker that sets `machines.local` to another
computer's name therefore fails before any operation runs on the wrong
computer.

### Another Machine

Each worker writes a private SSH configuration, opens SSH, and forwards the
remote daemon's Unix socket. The daemon is discovered remotely with
`stead-machine attach --print-socket`; configure the forced command as described
below. The generated file sets a safety block first, then includes your SSH
configuration, so your aliases, `ProxyJump` chains, users, ports, and
identities apply while these options win for every hop:

```text
Host *
  UserKnownHostsFile <knownHostsFile>
  GlobalKnownHostsFile none
  StrictHostKeyChecking yes
  BatchMode yes
  IdentityAgent none
  ForwardAgent no
  ForwardX11 no
  ControlMaster no
  ControlPath none
  PermitLocalCommand no
  UpdateHostKeys no
  ConnectTimeout 10
  ServerAliveInterval 15
  ServerAliveCountMax 3
Include <configFile>
```

Two options cannot be neutralized from the block: `SendEnv` entries in your
configuration still forward those variables, and a `ProxyCommand` in your
configuration runs as written on the worker host. Keep both out of the hosts
Stead uses.

## Install the daemon

Build the static Rust daemon with `pnpm --filter machine build` and install the
target-specific `stead-machine` binary on each box. Configure it with
`config.toml`; it writes diagnostics to `daemon.log` and does not send events to
Sentry. See [observability](observability.md#machine-daemon).

Restrict the hub's key to daemon socket attachment in the box user's
`~/.ssh/authorized_keys`:

```text
restrict,port-forwarding,command="/usr/local/bin/stead-machine attach --print-socket" ssh-ed25519 AAAA... stead-hub
```

`port-forwarding` is required because the hub forwards the daemon's Unix socket.
OpenSSH's `permitopen` option restricts TCP forwarding destinations, not Unix
socket paths. Keep this key limited to a dedicated account and use
`from="<hub address>"` when the hub's address is stable.

On jump hosts, allow forwarding only to the next TCP hop, for example
`restrict,port-forwarding,permitopen="box:22"`. Set sshd's
`ClientAliveInterval` so a box notices a vanished hub.

To migrate a `serve --stdio` forced command, install the Rust binary and
`config.toml`, then change the command to `attach --print-socket`.

The daemon implements repository inspection and worktree operations through
the typed GitService. It locates repositories only inside registered roots and
uses the located `.git` entry for status requests. Deploy the API and daemon
from the same protocol-compatible build.

One request shape is not additive: the `fs.grep` request carries its bounds in
`bounds` (with a nullable `fileBytes`), not in the removed `budget` field. The
API validates the patterns and owns the cursor and the bounds, so either build
refuses the other's request as invalid parameters. A new API reports an old
daemon as Machine unusable; an old API reports a new daemon's refusal as
`invalid_input` (the Machine refused the request as invalid). Deploy the API
and every daemon together.

The mutation-result compatibility below applies only within one protocol
version. The handshake rejects peers with different protocol versions. For the
protocol-11 inventory release, upgrade the hub and daemon together.

Mutation results are additive in the same way, so update the hub before the
daemon. A hub newer than the daemon still accepts an old daemon's `edit` and
`write` results. An old edit keeps its post-edit `content`, `shownRange`, and
`diff`, because the owner UI numbers such a part from the `diff` header;
`lineCount` and `display` are mapped when the daemon sends them, and an edit
that carries `display` drops its `diff`. An old write keeps only `created`,
`replaced`, and `lineCount`. A hub older than the daemon refuses a status-only
write or a display-carrying edit, because it still requires the fields this
protocol revision stopped sending. These result shapes share a protocol
version. The hub still checks the daemon version during the handshake.

## Machine identity

The daemon keeps an instance id in `instance.json` in its configuration
directory. That directory is `STEAD_MACHINE_CONFIG_DIR` when it is set,
`$XDG_CONFIG_HOME/stead-machine` when that variable is set, and
`~/.config/stead-machine` otherwise. The Rust daemon reads the id the Node
daemon wrote, so existing bindings survive the upgrade.

The daemon creates the id once and reports it from its bootstrap service at
every connection. Stead binds
each Machine name to the first id it sees. A daemon that answers with another
id is refused with `machine_identity_mismatch`, and the Machine reads offline
until an operator acts.

After a legitimate reinstall, run `pnpm --filter api machines:forget <name>` on
the hub. The next handshake binds the new id. Copying the configuration
directory also copies the id, so the binding catches misconfiguration rather
than impersonation.

The local child and any SSH login for one Machine must use one configuration
directory. A second directory creates a second instance id, and the second path
to answer for the name gets `machine_identity_mismatch`. Set
`STEAD_MACHINE_CONFIG_DIR` identically for both paths.

## Upgrading

Deploy the installation and Machine daemon from the same release when the
Machine protocol changes. Replace any separately installed remote daemon as
part of that rollout. If you roll back, restore the matching installation and
daemon together.

The Machine daemon must report the protocol version in
`packages/machine-protocol/proto/protocol.json` for the hub release you run.
A daemon with another version shows as "update required" until you replace
the binary. Run `stead-machine info` on each box to read the release, build,
protocol version, and instance id. The Node daemon predates the gRPC handshake
and shows as offline.

The Machines list and the `machine://` listing show each Machine's OS and
architecture once a handshake reports them.

This release removes `tools.nativeExecutorId` and moves the host into
`machines.hosts`. Deploy the configuration change and the database migration
together, and take a backup first: a rollback from this release restores that
backup.

1. Add a `machines.hosts` entry named after the old `tools.nativeExecutorId`
   value. Bound host Chats keep their executor, because the stored value stays
   the same.
2. Set `machines.local` and `machines.default`. Set one value on every worker.
3. Remove `tools.nativeExecutorId`. Startup fails while it remains.
4. Rewrite every `^/` path allow to `^machine://[^/]+/`. A `^/` regex fails
   startup and names the clause. Reject clauses in any spelling keep working,
   because a reject also sees the projected path.
5. Register the host's paths with `stead-machine paths add`, as described
   under [Register paths](#register-paths). A configuration that still has
   `roots` fails startup. Follow [Migrate from roots](#migrate-from-roots) to
   replace it manually.

An existing host Chat detaches with `executor_absent` when the configuration has
no entry named after its stored executor. A Chat that names a Machine the
configuration no longer declares detaches the same way.

An old `tools.nativeExecutorId` outside the Machine name grammar
(`[a-z0-9-]{1,63}`), such as `personal_host`, stops the migration with a named
error, and nothing changes. Rename it in the database before the upgrade, then
name the host entry after the new value:

```sql
BEGIN;
UPDATE chats SET workspace_executor_id = 'personal-host-a' WHERE workspace_executor_id = 'personal_host';
UPDATE checkouts SET executor_id = 'personal-host-a' WHERE executor_id = 'personal_host';
UPDATE project_repository_defaults SET executor_id = 'personal-host-a' WHERE executor_id = 'personal_host';
UPDATE projects SET default_executor_id = 'personal-host-a' WHERE default_executor_id = 'personal_host';
COMMIT;
```

The migration converts every stored `machine:<name>` executor to `<name>` and
every stored bare root to a `machine://` locator. It rewrites one transaction
and fails on an unknown executor value, so a failed run changes nothing.

Every host path a Run touches, including `bash` and its background jobs, runs
through the host daemon under its registered paths.

## Register paths

On the box, as the daemon's user:

```bash
stead-machine paths add ~/work/shop --recursive
stead-machine paths add ~/machine-notes.md
stead-machine paths list
stead-machine paths remove ~/work/shop --recursive
```

Paths and limits live in `config.toml` in the configuration directory. An entry
with a terminal `/**` is a directory root: it admits that directory and every
path below it. Any other entry is an exact path and admits only the file at that
address. Write `/**` alone to cover `/`. There is no glob expansion: no other
pattern is interpreted, and a missing path keeps the scope it was registered
with.

An exact path covers file operations only. File stat, read, edit, and write work
at that address, and a write creates the file when its parent directory already
exists. A directory list, recursive search, Workspace entry, command working
directory, and git operation need a directory root that contains the address. A
symbolic link at an exact path does not extend reach: the resolved target must
also be an exact path or lie inside a directory root, and an admitted edit
changes the target and keeps the link.

The daemon also reports `STEAD.md` beside its `config.toml` as the Machine
instruction file, whether or not the file exists, and adds that address to its
own path list. Do not add it to `paths`; the duplicate is harmless but
unnecessary. The configuration directory is `STEAD_MACHINE_CONFIG_DIR`, then
`$XDG_CONFIG_HOME/stead-machine`, then `~/.config/stead-machine`. No setting and
no `paths` entry is needed for the file.

To provide Machine guidance, create that `STEAD.md` as the daemon's OS user.
Describe installed toolchains, local commands, and environment constraints.
Keep owner-specific preferences in personalization or Project instructions.
Every owner working on the Machine receives this guidance, so do not put secrets
or private owner notes in it.

Use ordinary `read`, `edit`, and `write` permission groups to control access to
the reported Machine locator. Do not register the configuration directory
recursively to enable the file. Its conventional exact entry is sufficient.
Removing or emptying the file stops future loads, not replay of a stored block.
See [Machine instruction file](../reference/instruction-files.md#machine-instruction-file)
for triggers, scope, precedence, and epoch behavior.

The Rust daemon does not read the Node daemon's `roots.json`; register the
directories again after upgrading. A change applies to the next call without a
restart. The daemon refuses every other address with `path_not_registered`.
Paths bound addressing only: anything running as that user, including Machine
`bash` and Workspace MCP servers, can edit the file. The hub has no operation
that changes paths.

The host Machine needs paths too, registered on the host as the Stead process
user. A host Chat served by another worker over SSH is already bounded, so
register the directories you work in before the upgrade. In development,
`pnpm dev` sets `STEAD_MACHINE_COMMAND` and `STEAD_MACHINE_CONFIG_DIR` and runs
`apps/api/scripts/dev-machine-host.mts`, which registers the repository's
parent directory and the operating system's temporary directory. Those cover the
default `.stead-worktrees` directory beside the clone.

Host Workspace context is bounded by the same directory roots. A Workspace must
lie inside a root to be entered. A directory instruction chain or Workspace skill
source needs a directory root. Register each directory that holds a Workspace,
a chain, or a skill package a host Run must see. An exact path does not start
a directory chain, but a trigger on it still considers the Machine instruction
file. An exact prompt-import target uses ordinary file admission.

A git worktree on a Machine must lie inside a registered directory root, because
the daemon decides the worktree directory before any git call. By default a new
worktree sits in a sibling `.stead-worktrees` directory of the source clone, so
register the source clone's parent directory, not only the clone itself;
`stead-machine paths add ~/work --recursive` covers both. If you would rather
keep the worktrees elsewhere, register that directory too and set `worktree_base`
on the main checkout inside a root, for example
`machine://devl/home/me/work/trees`. A directory no root contains answers
`path_not_registered` and starts no git command. A git result path outside
every root, such as a repository whose toplevel sits above them or a worktree
kept elsewhere, is refused the same way rather than reported as a locator.

### Migrate from roots

This release replaces `roots` with `paths`. The daemon rejects the removed key
as an unknown field. It provides no legacy parser, migration command, or
automatic repair.

1. Stop the daemon.
2. Save a copy of its `config.toml` for rollback.
3. Replace `roots` with `paths` manually. Append `/**` to each old directory
   address. Use `/**` for `/` and preserve `[limits]`.
4. Deploy matching hub and daemon releases together, then start them.

For example, replace `roots = ["/srv/work", "/"]` with
`paths = ["/srv/work/**", "/**"]`.

To roll back, stop the hub's API and workers and each affected daemon. Restore
each daemon's saved configuration. Restore the matching previous hub and daemon
releases, then start them together. Restoring only the daemon leaves a protocol
mismatch.

## Machine limits

Each Machine sets its own capacity; the installation sets none per Machine.
The daemon defaults to 32 running jobs and a 64 MiB output cap for each stream.
Configure the limits in `config.toml` in the daemon's configuration directory:

```toml
paths = ["/home/me/work/**"]

[limits]
max_running_jobs = 32
job_output_bytes = 67108864
```

`max_running_jobs` refuses a new job with `limit_reached` while that many jobs
run. It protects against a Run that starts commands in a loop; it does not
control load. `job_output_bytes` is the most each output stream of a job writes
to disk. Past the cap, the daemon stops recording that stream and the command
keeps running. **Breaking:** `tools.bash.maxProcesses` is removed from
installation configuration, and an existing config with that key fails startup.

## Permissions

Permission groups match the canonical, decoded Machine locator, for example
`machine://devl/home/me/work/shop/src/app.ts`, including `bash` `cwd` and both
`enter_workspace` spellings. An allow is decided on that locator, so a rule
names the Machine it admits:

```jsonc
{
  "tools": {
    "permissions": {
      "read": {
        "allow": true,
        "reject": [
          { "field": "path", "regex": "^machine://[^/]+/opt/secret(/|$)" },
          { "field": "path", "regex": "^machine://[^/]+/home/me/\\.ssh(/|$)" },
        ],
      },
    },
  },
}
```

A path regex that begins with `^/` fails startup and names the group, the list,
and the clause index. Rewrite it once in canonical form. A literal clause
stays a substring match, so `"/opt/secret"` matches
`machine://devl/opt/secret/key` too. A reject also sees the projected path
without the scheme and Machine name, so an older reject spelling keeps
refusing every Machine.

The recommended portable policy allows `read`, `edit`, `write`, and `bash` for
every path, so configuring Machines with it exposes every registered root to
every eligible user. To scope access, allow per Machine:

```jsonc
{
  "tools": {
    "permissions": {
      "read": {
        "allow": [
          { "field": "path", "regex": "^machine://devl/home/me/work/" },
        ],
        "reject": [
          { "field": "path", "regex": "^machine://[a-z0-9-]+/.*/\\.ssh(/|$)" },
        ],
      },
    },
  },
}
```

## Local development Machine

`pnpm db:up` also starts `stead-machine`, a container that serves the daemon
over sshd on `127.0.0.1:2622` (`STEAD_MACHINE_SSH_PORT` moves it). Build the
daemon first with `pnpm --filter machine build`: the container runs the bundle
from the working tree, so a rebuild applies to the next session without
rebuilding the image.
Its daemon reads `SENTRY_DSN` and `SENTRY_ENVIRONMENT` from
`apps/machine/.env.local` when that file exists; recreate the container after
editing it (`docker compose up -d machine`).

On each start the container creates what is missing and writes it to
`.stead-dev/machine/` at the repository root: a hub key pair (`id_ed25519`)
authorized only for the daemon, and `known_hosts` pinning the box's host key.
Register the box as `docker` with those two files:

```jsonc
{
  "machines": {
    "ssh": {
      "knownHostsFile": "../../.stead-dev/machine/known_hosts",
      "identityFile": "../../.stead-dev/machine/id_ed25519",
    },
    "hosts": { "docker": { "destination": "box@127.0.0.1:2622" } },
  },
}
```

`knownHostsFile` applies to every Machine. To keep other hosts on
`~/.ssh/known_hosts`, omit it and append the box's line instead:
`cat .stead-dev/machine/known_hosts >> ~/.ssh/known_hosts`.

The box's one root is `/home/box/work`, addressed as
`machine://docker/home/box/work`; clone repositories there. Its home directory
and host key live in the `stead-machine-home` and `stead-machine-hostkeys`
volumes, so they survive `pnpm db:down`; `pnpm db:reset` deletes them with the
database. The files are owned by uid and gid 1000; set `STEAD_HOST_UID` and
`STEAD_HOST_GID` when yours differ, or the hub's ssh cannot read the key.

## Status

`GET /api/v1/machines`, the settings page, and a Chat's session details
sidebar list each Machine's state, last seen time, last failure reason
(`unreachable`, `host_key_mismatch`, `auth_failed`, `incompatible_version`,
`session_lost`, `identity_mismatch`), versions, the OS and architecture the
daemon reported, and paths. A probe runs every minute on a `runs` worker. A
process probes and records status only for an entry it can reach: its
`machines.local` entry or an entry with a destination. A worker therefore
records nothing for a host entry of another computer. A
Machine is online when it was reached within 150 seconds and after its last
failure. A Chat bound to an offline Machine keeps its Workspace, and only
operations on that Machine fail.

Status changes are pushed to signed-in clients over the live WebSocket as
`machine.upserted`, and a Machine removed from the configuration is pruned on
the next probe and pushed as `machine.deleted`, so open views update without
polling. Online is derived from elapsed time, not stored: a client shows the
last status it received. While the probe runs, that is the
current state within a minute. If nothing writes status at all — every `runs`
worker is down, or the probe job is disabled — no message is sent, so a
connected client keeps the last value it saw until it reconnects or receives
`resync`, which refetches the list. Treat a stale "online" in a long-idle tab
as expected rather than as evidence the Machine is reachable.

## Threats

- **Model-addressed remote execution.** The model chooses among the
  `machine://` addresses your permission groups admit. Machine operations run
  as the Machine user without a sandbox, the host Machine included.
- **The host Machine is the worker's computer.** `machines.local` names it, and
  a wrong name fails the identity handshake instead of running the operation.
  It shares that computer with the worker process, so give its entry the
  registered paths and permissions the worker user should reach.
- **Shared boxes run repository commands.** Entering a Machine Workspace is the
  trust decision for its `.mcp.json`: any user allowed to enter it starts that
  repository's servers as the Machine user.
- **No isolation between users on a box.** All users act as one OS user and can
  read or change each other's files, instructions, and MCP configuration on
  that box. Hub-held state (bindings, Workspace MCP clients, results) stays
  owner-scoped.
- **Hub key compromise.** The forced command limits a dedicated key to starting
  the daemon; identities from your included configuration keep whatever
  authority you gave them.
- **Secrets.** `.mcp.json` interpolation runs on the box with the box's
  environment; the hub never sends commands, URLs, or headers. The host box's
  daemon gets only the base environment, so a Workspace declaration cannot read
  a worker-only variable by name. The daemon still runs as the worker's OS user:
  a `{path:...}` location reaches every file that user can read, and the daemon
  can read process environment data accessible to that user. Run the host daemon
  as a separate OS user when hub credentials must stay out of host Workspaces.
  Values the box resolves come back only for redaction.
