---
summary: "The native bash tool: the model supplies shell text and the current Machine, another Machine, or an ssh:// host runs it under that Machine user's authority"
read_when:
  - you need to know how a bash call's cwd, environment, and output work
  - you need to know what happens when a bash attempt stops without a proven outcome
spec: bash-execution
configured_by:
  - ../../operator/native-files.md
  - ../../operator/ssh.md
---

# bash

## Purpose

`bash`, when offered, runs shell text as `bash -c` on the target Machine. A bare or
relative `cwd` resolves on the current Machine, whose default directory is the
trusted bash working directory (defaulting to the API process cwd). A
`machine://` `cwd` runs the command on that Machine instead. It is not tenant
isolation.

## Arguments

| Argument    | Meaning                                                                     |
| ----------- | --------------------------------------------------------------------------- |
| `command`   | the shell text to run under `bash -c`                                       |
| `cwd`       | optional literal working directory                                          |
| `env`       | optional string-record environment additions                                |
| `async`     | optional boolean; start a host command as a background job                  |
| `unlimited` | optional boolean; request no job lifetime, only when the operator allows it |

## Result

The model reads plain text, not JSON: one status header `exit <code>`, continued
with `, <seconds> s` (one decimal) when the producer measured the command's wall
time from spawn to settlement, then stdout verbatim, then a `[stderr]` line and
the stderr when it is non-empty. A result with both streams empty says
`(no output)`. `[output cut at the bound]` marks output a stream bound cut,
and a bracketed cap notice can end the text; a result only the global result cap
shortened ends with its notice and no such marker. A stored result without a
wall time renders the bare header.

An asynchronous host command returns immediately with a `job://bash-<n>`
locator, cause `async`, and elapsed time. Its text has no exit header:
“The command continues in the background as job://bash-7. You get a notice
when it settles. Do not poll it.” The durable
[job record](../locators/job.md) holds its eventual state and captured outputs.

A stream that does not fit its inline share keeps its first lines, one
`[lines <a>-<b> omitted; …]` line, and its last lines. When the Run can read
artifacts, that line names the stored part
(`read artifact://bash-<n>/stdout:L<a>-<b>`) and the text ends with
`[full result: artifact://bash-<n>/stdout (<lines> lines)]` (`1 line` for one);
both streams that
do not fit are named in one notice. A failed write, or a Run that cannot read
artifacts, renders `[lines <a>-<b> omitted; full result not stored]` instead
and names no locator. The global result cap never shortens a `bash` result: the
tool's own preview is its inline bound.

A failing command is a `command_failed` result whose message is the same text
shape, with the non-zero exit code. A stopped command is a `timed_out` result
whose message starts with `timed out` and the measured elapsed time in seconds,
and names no exit code: the process was stopped, not exited. A deadline that
ended the call before a command started names no time, because nothing
measured one. The stored result keeps the exit code, both bounded streams, the
`cut` flag its producer set, and the wall time, and carries no field naming the
operation or the Machine.

## Behavior

`async: true` is available only when the command runs in this worker, which is
the case when its resolved `cwd` is on this process's `machines.local`. A
working directory on another Machine, or an `ssh://` directory, rejects either
background field, even when false, with
"`async` is unavailable for Machine `<name>` on this attempt. Run the command
synchronously." A Machine Workspace's omitted working directory is a Machine
target too. An unlimited request is refused before spawn unless the operator
permits it. The model cannot provide a duration or override a bound.

A foreground command on this Machine that runs past the foreground bound moves to the
background. The bound is the lesser of the operator's foreground setting and
the call timeout; see [background jobs](../../operator/background-jobs.md#bound-jobs).
The call then returns `backgrounded` with cause `time`, the command keeps
running as a job, and the output captured before the move is the start of its
stored output. The call timeout never stops, rejects, or marks unknown a command
it runs.

A steer or interrupt received during a foreground command on this Machine also moves it
to the background, with cause `message`. The model receives the authoritative
tool result before the new message is delivered. The
command keeps running, and its result carries no interrupt marker. One message
can move every host command in the current step. A pending message also applies
to a host command that starts before the step delivers it. Reads and `grep`
continue to their results on a steer; an interrupt still cancels them. SSH and
Machine commands keep their interrupt cancellation behavior, including a
Machine Workspace call whose `cwd` is omitted.

A failed move stops the command: a proved stop is a `timed_out` result with the
captured output and a message that names the failed move, and an unproved stop is
`outcome_unknown`. If the promotion's database outcome remains unresolved, the
Run waits for its durable result, even beyond 750 ms. A committed promotion
returns `backgrounded`. A Run cancellation stops a command that is still in
the foreground, and never one that already moved. A command on an `ssh://` or
`machine://` directory keeps its call deadline and does not move.

A background job survives completion, failure, and cancellation of its starting
Run. The composer's Stop leaves it running. The owner jobs API and Chat deletion
can stop it. The Machine daemon stops it during orderly shutdown.

`bash` accepts an optional literal `cwd` and string-record `env`. An absolute
`cwd` is used as given; a relative `cwd` resolves from the Workspace root while
a Workspace is entered and otherwise from the trusted bash working directory,
or, when none is configured, the working directory of the process that executes
the Run. When omitted, that same default directory is used. A `cwd` that
names a locator scheme is refused with `invalid_path` while a Workspace is
entered, except a [`machine://`](../locators/machine.md) locator, which runs the
command on that Machine with the same managed base and bounds. Inside a Machine
Workspace an omitted or relative `cwd` resolves on the Machine and a bare
absolute `cwd` is the Machine's own path. An
[`ssh://`](../locators/ssh.md) locator runs the command on that host as its
login user, whenever the operator enabled ssh locators; it is never projected,
so it addresses its own host inside any Workspace. The directory must be
enterable before the attempt is recorded, and no shell expansion is applied to
the argument. An `ssh://` directory is the exception: only the host can test it,
so that attempt is recorded first, and a directory its login user cannot enter
still gives the same `unavailable` refusal with the command not run.

The description tells the model to set the directory with `cwd` and not with a
`cd` in `command`: inside an entered Workspace it gives no `cwd` or one relative
to the Workspace root, and with no Workspace it gives an absolute `cwd`. The
guidance is advisory; a submitted `cd` runs as written and permission rules
match the `command` text as submitted.

A Run with an active Workspace pin must use the pinned Machine. The Hub checks
the projected and Machine-resolved `cwd`, including the default Workspace root,
against the pinned root before it starts a process. It refuses another Machine,
an `ssh://` `cwd`, or a path outside the root. It does not inspect `command`.
The command keeps the Machine user's native authority, so the pin does not
confine the process or stop scripts from affecting paths outside the root. A
previously started job keeps that authority. Path changes after preflight are
not prevented by the pin. An unavailable pin refuses Bash until verification
succeeds or the owner removes it from an idle Chat. See
[Workspace pin](enter-workspace.md#workspace-pin).

The pin does not restrict `read`, Knowledge operations, or MCP calls. Those
calls use their existing authorization.

Each call starts a fresh process, so its working directory, environment, and
shell state do not persist. The child receives the fixed managed base (`PATH`,
`LANG=C.UTF-8`, `HOME`, `TMPDIR`, `USER`, `LOGNAME` when set, and `TERM=dumb`)
plus the call's additions as its initial environment; base variables cannot be
replaced. Bash, its launcher, or the runtime may add variables such as `PWD`,
`SHLVL`, and `_` before a command prints its environment.

An `ssh://` command is the exception to that base: it starts from the remote
login shell's own environment and receives only the call's `env` additions. Each
key must be an identifier (`[A-Za-z_][A-Za-z0-9_]*`), a value holding NUL is
refused, and a managed base name is refused there too. The entries travel inside
the script on stdin, never on an `ssh` argv.

The shared model-facing neutralizer escapes reserved tool delimiters in the
copy sent to the model. Host `bash` can also discover a mounted Knowledge root
through ordinary filesystem commands; that is separate from the owner-scoped
`knowledge_search` and `kb://` capabilities.

### Credential redaction

Every bounded stream, its stored artifact parts, and the stored result pass
through one redaction routine before the result leaves the API, each occurrence
of a configured credential becoming `[REDACTED]`. The set stays in that process:
neither an `ssh://` host nor a Machine ever receives it. The operator configures
which values are members
([native files](../../operator/native-files.md#credential-redaction-in-bash-output)).

The bound is applied on raw positions. The host and an `ssh://` capture keep a
lookahead of the longest member past the byte bound, so a member that starts
before the bound is found whole and leaves a marker. When Stead itself cut the
capture (a capture or transport limit, or a timeout), the incomplete member
prefix at the cut is dropped rather than shown. A Machine keeps no lookahead, so
a member its 32,000-unit bound cut is dropped without a marker. A command that
exits on its own keeps any partial value it printed itself.

Matching is exact substring replacement, so an encoded or split form (`base64`,
`cut`, or a value assembled from pieces) is not matched. Native `read`/`grep`,
another tool's result, and a Workspace's own `.mcp.json` secrets are outside
this set.

Redaction blocks accidental verbatim echo only. It does not stop a model that
intends to exfiltrate through encoded or split output; the permission policy and
process isolation remain the controls for that.

## Bounds

Each stream is bounded at the operator-configured byte bound
([native files](../../operator/native-files.md)) on the Stead host and for an
`ssh://` command, whose buffers take that byte count as it is. A Machine keeps
the 32,000-unit stream bound of the Machine protocol. A cut stream is reported
as `[output cut at the bound]`.

Background jobs instead use the operator's job lifetime, measured from spawn.
An allowed unlimited job has no lifetime. See
[background jobs](../../operator/background-jobs.md) for operator settings,
stop controls, and deployment behavior.

When the Run can read artifacts and the write succeeds, a stream over its inline
share is stored as one artifact part named `stdout` or `stderr` in one artifact,
so the model reads the rest through `artifact://bash-<n>/<stream>`. The streams
that do not fit share the inline budget equally, and a quarter of each share is
the head. The artifact holds captured output after redaction, in bytes, and is
marked incomplete when the byte bound cuts it. A stream that parses as JSON is
stored with the JSON content type.

A call is a fresh process with no state carried into the next one. A Machine
call shares the managed base, input, and time bounds but keeps its own
32,000-unit stream bound and its own process bound of one. A standalone
`ssh://` command remains foreground-only. It uses one `bash -s` process per
call, the host stream bound, and the call's remaining time.

## Errors

An unproven stop leaves the attempt `outcome_unknown` as a tool observation
while the Run continues; inspect the workspace before retrying. See
[mutation recovery](../mutation-recovery.md) for the durable attempt fence and
crash-recovery termination.

The Machine daemon accepts at most 32 running jobs by default. An async request
that exceeds its capacity returns `limit_reached` before the job runs. See
[background jobs](../../operator/background-jobs.md) for operator configuration.

A Machine command fails with `machine_not_found` for an unconfigured Machine and
`machine_unavailable` before anything was sent; a command whose session is lost
after dispatch settles as `outcome_unknown` and the Machine terminates its
process group. See [machine](../locators/machine.md#errors).

An `ssh://` command that ends before its end trailer — timeout, cancellation,
or a dropped session — is `outcome_unknown` and is never replayed, because the
hub cannot prove the remote stop. Before the command starts, a refused
connection is `ssh_unavailable` with a reason, and a host without `bash` is
`ssh_unsupported_host`. A working directory the login user cannot enter is
`unavailable` and the command does not run. See
[ssh locators](../locators/ssh.md#errors).

## Configured by

[native files](../../operator/native-files.md) enables the `bash` entry and the
trusted bash working directory, and
[Machines](../../operator/machines.md) declares the current Machine. [SSH locators](../../operator/ssh.md) enables an `ssh://` `cwd` without a Machine
of its own. A call is gated by the `bash` permission group, described in
[tool-call permissions](../../operator/tool-call-permissions.md).
