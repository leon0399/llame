//! `GitService`: repository facts, status, and worktree management.

mod include;
mod listing;

use machine_core::idempotency::CachedOutcome;
use machine_core::{Context, ExecutionPathError, IdempotencyCache};
use machine_protocol::v1::{
    Change, ChangeCounts, Commit, CreateWorktreeRequest, CreateWorktreeResponse,
    DeleteWorktreeRequest, DeleteWorktreeResponse, GetRepositoryRequest, GetRepositoryResponse,
    GetStatusRequest, GetStatusResponse, GitFailure, GitFailureReason,
    InspectWorktreeRemovalRequest, InspectWorktreeRemovalResponse, ListWorktreesRequest,
    ListWorktreesResponse, LocateRepositoryRequest, LocateRepositoryResponse, Operation,
    OperationKind, Remote, Repository, Status, SubmoduleMode, Upstream, Worktree,
    WorktreePathState, WorktreeRemovalInspection, WorktreeRemovalInspectionState, Worktrees,
    create_worktree_response::Result as CreateResult,
    delete_worktree_response::Result as DeleteResult,
    get_repository_response::Result as RepoResult,
    get_status_response::Result as StatusResult,
    git_service_server::{GitService, GitServiceServer},
    inspect_worktree_removal_response::Result as InspectionResult,
    list_worktrees_response::Result as ListResult,
    locate_repository_response::Result as LocateResult,
};
use machine_protocol::v1::{
    GetWorktreeRemovalOutcomeRequest, GetWorktreeRemovalOutcomeResponse, RemovalOutcomePending,
    RemovalOutcomeUnknown, get_worktree_removal_outcome_response::Result as RemovalOutcome,
};
use prost_types::Timestamp;
use std::{
    fs,
    io::Read as _,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::{Duration, Instant, SystemTime},
};

use rustix::{
    fs::{FileType, Mode, OFlags, fstat, openat},
    io::Errno,
    process::{Pid, Signal, kill_process_group},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use tonic::{Request, Response, Status as RpcStatus};

#[cfg(test)]
static GIT_PATH_OVERRIDE: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

#[cfg(test)]
std::thread_local! {
    static ADMIN_GITDIR_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

const OUTPUT_MAX: usize = 1024 * 1024;
const STDERR_MAX: usize = 4096;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const LIST_TIMEOUT: Duration = Duration::from_secs(5);
const WORKTREE_ADMIN_MAX_ENTRIES: usize = 256;
const WORKTREE_ADMIN_MAX_BYTES: usize = 64 * 1024;

fn removal_cache_key(id: &str, path: &str, force: bool) -> String {
    format!("{}:{id}:{}:{path}:{force}", id.len(), path.len())
}

fn removal_refusal(error: ExecutionPathError) -> GitFailure {
    let reason = match error {
        ExecutionPathError::MountedTarget | ExecutionPathError::NestedMount => {
            GitFailureReason::WorktreeMountPresent
        }
        ExecutionPathError::Busy
        | ExecutionPathError::Capacity
        | ExecutionPathError::InvalidIdentifier
        | ExecutionPathError::IdentifierConflict
        | ExecutionPathError::StaleEpoch
        | ExecutionPathError::UseNotFound
        | ExecutionPathError::RemovalNotFound
        | ExecutionPathError::UseConflict
        | ExecutionPathError::RemovalConflict
        | ExecutionPathError::RemovalStarted
        | ExecutionPathError::RequestMismatch
        | ExecutionPathError::PathAdmissionChanged
        | ExecutionPathError::DirectoryMissing
        | ExecutionPathError::NotDirectory
        | ExecutionPathError::PhysicalPathChanged
        | ExecutionPathError::TopologyChanged
        | ExecutionPathError::PhysicalEvidenceUnavailable => {
            GitFailureReason::RemovalProtectionConflict
        }
    };
    failure(reason, "")
}

pub fn service(context: Context) -> GitServiceServer<Git> {
    GitServiceServer::new(Git {
        context,
        create_cache: IdempotencyCache::default(),
        delete_cache: IdempotencyCache::default(),
        listings: listing::ListingCoordinator::default(),
    })
}
pub struct Git {
    context: Context,
    create_cache: IdempotencyCache<Result<Worktree, GitFailure>>,
    delete_cache: IdempotencyCache<Result<(), GitFailure>>,
    listings: listing::ListingCoordinator,
}
#[derive(Debug)]
struct Output {
    status: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    timed_out: bool,
    bounded: bool,
    stderr_bounded: bool,
}
fn failure(reason: GitFailureReason, stderr: impl Into<String>) -> GitFailure {
    GitFailure {
        reason: reason as i32,
        message: String::new(),
        stderr: stderr.into(),
    }
}
fn invalid(message: &str) -> GitFailure {
    GitFailure {
        reason: GitFailureReason::InvalidInput as i32,
        message: message.into(),
        stderr: String::new(),
    }
}

fn parse_creation_ack(
    value: Option<&machine_protocol::v1::ExecutionPathAck>,
    field: &str,
) -> Result<machine_core::ExecutionPathAck, GitFailure> {
    let Some(value) = value else {
        return Err(invalid(&format!("{field} is required")));
    };
    let Ok(epoch) = uuid::Uuid::parse_str(&value.epoch) else {
        return Err(invalid("execution path acknowledgement is invalid"));
    };
    let Ok(evidence_id) = uuid::Uuid::parse_str(&value.evidence_id) else {
        return Err(invalid("execution path acknowledgement is invalid"));
    };

    Ok(machine_core::ExecutionPathAck::from_parts(
        epoch,
        evidence_id,
    ))
}

fn creation_refusal(_: ExecutionPathError) -> GitFailure {
    failure(GitFailureReason::RemovalProtectionConflict, "")
}

fn process_failure(out: &Output) -> GitFailure {
    let reason = if out.bounded {
        GitFailureReason::OutputTooLarge
    } else if out.timed_out {
        GitFailureReason::TimedOut
    } else {
        GitFailureReason::GitFailed
    };
    let stderr = if out.stderr_bounded {
        "[stderr omitted because it exceeded the output limit]".into()
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        redact_url_credentials(&stderr).into_owned()
    };
    failure(reason, stderr)
}
fn succeed(out: &Output) -> bool {
    out.status == Some(0) && !out.bounded && !out.timed_out
}
fn text(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(bytes)
}
fn line(out: &Output) -> String {
    text(&out.stdout).trim_end_matches(['\r', '\n']).to_owned()
}
async fn read_capped<R: AsyncRead + Unpin>(mut input: R, limit: usize) -> (Vec<u8>, bool) {
    let mut output = Vec::with_capacity(limit.min(8192));
    let mut buffer = [0; 8192];
    let mut bounded = false;
    loop {
        match input.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let retained = limit.saturating_sub(output.len()).min(n);
                output.extend_from_slice(&buffer[..retained]);
                bounded |= retained < n;
            }
        }
    }
    (output, bounded)
}
struct ProcessGroup(Option<i32>);
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0.and_then(Pid::from_raw) {
            let _ = kill_process_group(pid, Signal::KILL);
        }
    }
}
async fn run(directory: &Path, args: &[&str], deadline: Instant) -> Output {
    run_mode(directory, args, deadline, GitMode::Unpinned, None).await
}
async fn run_os(directory: &Path, args: &[std::ffi::OsString], deadline: Instant) -> Output {
    run_mode(directory, args, deadline, GitMode::Unpinned, None).await
}
async fn run_pinned(directory: &Path, args: &[&str], deadline: Instant) -> Output {
    run_mode(directory, args, deadline, GitMode::Pinned, None).await
}
async fn run_listing_cancelled(
    directory: &Path,
    git_dir: &Path,
    args: &[&str],
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Output {
    run_mode(
        directory,
        args,
        deadline,
        GitMode::Listing { git_dir },
        Some(cancellation),
    )
    .await
}
enum GitMode<'a> {
    Unpinned,
    Pinned,
    Listing { git_dir: &'a Path },
}
fn child_wait_outcome<E>(
    result: &Result<Result<ExitStatus, E>, tokio::time::error::Elapsed>,
) -> (bool, Option<i32>) {
    match result {
        Ok(Ok(status)) => (false, status.code()),
        Ok(Err(_)) | Err(_) => (true, None),
    }
}
/// The hardened git invocation shared by every runner: argv-only, cleared environment, hooks and
/// fsmonitor off, and a process group. The returned directory holds the empty hooks path and must
/// outlive the child.
fn git_command(
    directory: &Path,
    args: &[impl AsRef<std::ffi::OsStr> + Sync],
    pinned: bool,
) -> Result<(Command, tempfile::TempDir), String> {
    git_command_with_git_dir(directory, args, pinned, None)
}
fn git_command_with_git_dir(
    directory: &Path,
    args: &[impl AsRef<std::ffi::OsStr> + Sync],
    pinned: bool,
    explicit_git_dir: Option<&Path>,
) -> Result<(Command, tempfile::TempDir), String> {
    let ceiling = pinned
        .then_some(directory.parent())
        .flatten()
        .filter(|_| explicit_git_dir.is_none());
    if explicit_git_dir.is_none()
        && pinned
        && ceiling.is_some_and(|path| path.to_string_lossy().contains(':'))
    {
        return Err("git ceiling path contains ':'".into());
    }
    let mut command = Command::new("git");
    if let Some(git_dir) = explicit_git_dir {
        command
            .args(["--git-dir"])
            .arg(git_dir)
            .args(["--work-tree"])
            .arg(directory)
            .args([
                "-c",
                "log.showSignature=false",
                "-c",
                "safe.bareRepository=explicit",
            ]);
    } else if pinned {
        command
            .arg(format!("--work-tree={}", directory.display()))
            .args([
                "-c",
                "log.showSignature=false",
                "-c",
                "safe.bareRepository=explicit",
            ]);
    }
    if let Some(ceiling) = ceiling.filter(|_| pinned) {
        command.env("GIT_CEILING_DIRECTORIES", ceiling);
        command.env("GIT_NO_LAZY_FETCH", "1");
    }
    let hooks = tempfile::tempdir().map_err(|e| e.to_string())?;
    command
        .args([
            "-c",
            &format!("core.hooksPath={}", hooks.path().display()),
            "-c",
            "core.fsmonitor=false",
            "-C",
        ])
        .arg(directory)
        .args(args)
        .env_clear()
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(ceiling) = ceiling.filter(|_| pinned) {
        command.env("GIT_CEILING_DIRECTORIES", ceiling);
        command.env("GIT_NO_LAZY_FETCH", "1");
    }
    for name in ["PATH", "HOME", "TMPDIR"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    #[cfg(test)]
    if let Some(path) = GIT_PATH_OVERRIDE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
    {
        command.env("PATH", path);
    }
    command.as_std_mut().process_group(0);
    Ok((command, hooks))
}
#[allow(clippy::too_many_lines)]
async fn run_mode(
    directory: &Path,
    args: &[impl AsRef<std::ffi::OsStr> + Sync],
    deadline: Instant,
    mode: GitMode<'_>,
    cancellation: Option<&CancellationToken>,
) -> Output {
    let command = match mode {
        GitMode::Unpinned => git_command(directory, args, false),
        GitMode::Pinned => git_command(directory, args, true),
        GitMode::Listing { git_dir } => {
            git_command_with_git_dir(directory, args, true, Some(git_dir))
        }
    };
    let (mut command, _hooks) = match command {
        Ok(value) => value,
        Err(message) => {
            return Output {
                status: None,
                stdout: vec![],
                stderr: message.into_bytes(),
                timed_out: false,
                bounded: false,
                stderr_bounded: false,
            };
        }
    };
    let mut child = match command.spawn() {
        Ok(v) => v,
        Err(e) => {
            return Output {
                status: None,
                stdout: vec![],
                stderr: e.to_string().into_bytes(),
                timed_out: false,
                bounded: false,
                stderr_bounded: false,
            };
        }
    };
    let mut group = ProcessGroup(child.id().and_then(|id| i32::try_from(id).ok()));
    let Some(stdout) = child.stdout.take() else {
        return Output {
            status: None,
            stdout: vec![],
            stderr: b"git stdout unavailable".to_vec(),
            timed_out: false,
            bounded: false,
            stderr_bounded: false,
        };
    };
    let Some(stderr) = child.stderr.take() else {
        return Output {
            status: None,
            stdout: vec![],
            stderr: b"git stderr unavailable".to_vec(),
            timed_out: false,
            bounded: false,
            stderr_bounded: false,
        };
    };
    let mut stdout_task = tokio::spawn(read_capped(stdout, OUTPUT_MAX));
    let mut stderr_task = tokio::spawn(read_capped(stderr, STDERR_MAX));
    let (timed_out, status) = if let Some(cancellation) = cancellation {
        tokio::select! {
            result = timeout(deadline.saturating_duration_since(Instant::now()), child.wait()) =>
                child_wait_outcome(&result),
            () = cancellation.cancelled() => (true, None),
        }
    } else {
        let result = timeout(
            deadline.saturating_duration_since(Instant::now()),
            child.wait(),
        )
        .await;
        child_wait_outcome(&result)
    };
    if timed_out {
        if let Some(pid) = group.0.and_then(Pid::from_raw) {
            let _ = kill_process_group(pid, Signal::KILL);
        }
        let _ = child.wait().await;
    }
    let readers = timeout(deadline.saturating_duration_since(Instant::now()), async {
        tokio::join!(&mut stdout_task, &mut stderr_task)
    })
    .await;
    let (stdout, stderr, stderr_bounded, reader_timed_out, bounded) =
        if let Ok((stdout, stderr)) = readers {
            let (stdout, stdout_bounded) = stdout.unwrap_or_default();
            let (stderr, stderr_bounded) = stderr.unwrap_or_default();
            (
                stdout,
                stderr,
                stderr_bounded,
                false,
                stdout_bounded || stderr_bounded,
            )
        } else {
            if let Some(pid) = group.0.and_then(Pid::from_raw) {
                let _ = kill_process_group(pid, Signal::KILL);
            }
            stdout_task.abort();
            stderr_task.abort();
            (Vec::new(), Vec::new(), false, true, false)
        };
    group.0 = None;
    Output {
        status,
        stdout,
        stderr,
        timed_out: timed_out || reader_timed_out,
        bounded,
        stderr_bounded,
    }
}
fn redact_url_credentials(text: &str) -> std::borrow::Cow<'_, str> {
    let bytes = text.as_bytes();
    let mut index = 0;
    let mut copied_until = 0;
    let mut redacted = None;
    while index < bytes.len() {
        if !bytes[index].is_ascii_alphabetic() {
            index += 1;
            continue;
        }
        let mut scheme_end = index + 1;
        while scheme_end < bytes.len()
            && (bytes[scheme_end].is_ascii_alphanumeric()
                || matches!(bytes[scheme_end], b'+' | b'.' | b'-'))
        {
            scheme_end += 1;
        }
        if bytes.get(scheme_end..scheme_end + 3) != Some(b"://") {
            index = scheme_end;
            continue;
        }
        let userinfo_start = scheme_end + 3;
        let mut authority_end = userinfo_start;
        while authority_end < bytes.len() {
            let Some(ch) = text[authority_end..].chars().next() else {
                break;
            };
            if ch == '/' || ch == '@' || ch.is_whitespace() {
                break;
            }
            authority_end += ch.len_utf8();
        }
        if authority_end > userinfo_start && bytes.get(authority_end) == Some(&b'@') {
            let output = redacted.get_or_insert_with(String::new);
            output.push_str(&text[copied_until..userinfo_start]);
            copied_until = authority_end + 1;
            index = copied_until;
        } else {
            index = authority_end;
        }
    }
    redacted.map_or_else(
        || std::borrow::Cow::Borrowed(text),
        |mut output| {
            output.push_str(&text[copied_until..]);
            std::borrow::Cow::Owned(output)
        },
    )
}
fn redact_remote_url(url: &str) -> String {
    redact_url_credentials(url).into_owned()
}
fn parse_remotes(value: &str) -> Vec<Remote> {
    value
        .split('\0')
        .filter(|s| !s.is_empty())
        .filter_map(|r| {
            let (key, url) = r.split_once('\n').or_else(|| r.split_once(' '))?;
            Some(Remote {
                name: key
                    .strip_prefix("remote.")?
                    .strip_suffix(".url")?
                    .to_owned(),
                url: redact_remote_url(url),
            })
        })
        .collect()
}
fn validate_branch(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with(['-', '/'])
        && !value.ends_with(['/', '.'])
        && !value.contains("..")
        && !value.contains("@{")
        && !value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c))
        && value.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && Path::new(part)
                    .extension()
                    .is_none_or(|extension| extension != "lock")
        })
}
fn root_result(guard: &machine_core::RootGuard, path: String) -> Result<String, RpcStatus> {
    let p = PathBuf::from(&path);
    if machine_core::guard::is_inside(guard.roots(), &p) {
        Ok(path)
    } else {
        Err(machine_core::refusal::path_not_registered())
    }
}
fn nearest_git(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let mut current = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()?.to_path_buf()
    };
    let ceiling = roots
        .iter()
        .filter(|r| current.starts_with(r))
        .min_by_key(|r| r.as_os_str().len())?
        .clone();
    loop {
        let entry = current.join(".git");
        if fs::metadata(&entry).is_ok() {
            return Some(entry);
        }
        if current == ceiling || !current.pop() {
            return None;
        }
    }
}
fn git_directory(entry: &Path) -> Option<PathBuf> {
    if entry.is_dir() {
        return Some(fs::canonicalize(entry).unwrap_or_else(|_| entry.to_path_buf()));
    }
    let content = String::from_utf8(read_regular_bytes(entry).ok()??).ok()?;
    let target = content.trim().strip_prefix("gitdir: ")?;
    let target = PathBuf::from(target);
    let target = if target.is_absolute() {
        target
    } else {
        entry.parent()?.join(target)
    };
    Some(fs::canonicalize(&target).unwrap_or(target))
}

fn alternate_paths(alternates: &[u8]) -> impl Iterator<Item = &[u8]> {
    alternates
        .split(|byte| *byte == b'\n')
        .map(|entry| entry.split(|byte| *byte == 0).next().unwrap_or_default())
        .filter(|entry| !entry.is_empty())
}

fn read_regular_bytes(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Git metadata is not a regular file",
        ));
    }
    let mut value = Vec::new();

    file.take(1024 * 1024 + 1).read_to_end(&mut value)?;
    if value.len() > 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Git metadata exceeds the size limit",
        ));
    }
    Ok(Some(value))
}

fn read_git_metadata_bytes(path: &Path, roots: &[PathBuf]) -> Result<Option<Vec<u8>>, GitFailure> {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !machine_core::guard::is_inside(roots, &resolved) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    read_regular_bytes(path).map_err(|_| failure(GitFailureReason::GitFailed, ""))
}

fn read_git_metadata(path: &Path, roots: &[PathBuf]) -> Result<Option<String>, GitFailure> {
    read_git_metadata_bytes(path, roots)?
        .map(|value| String::from_utf8(value).map_err(|_| failure(GitFailureReason::GitFailed, "")))
        .transpose()
}

fn checked_git_data(entry: &Path, roots: &[PathBuf]) -> Result<(PathBuf, PathBuf), GitFailure> {
    let entry = fs::canonicalize(entry).unwrap_or_else(|_| entry.to_path_buf());
    if !machine_core::guard::is_inside(roots, &entry) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    let Some(git_dir) = git_directory(&entry) else {
        return Err(failure(GitFailureReason::GitFailed, ""));
    };
    let inside = |path: &Path| machine_core::guard::is_inside(roots, path);
    if !inside(&git_dir) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    let common_dir = read_git_metadata(&git_dir.join("commondir"), roots)?
        .map(|value| {
            let value = PathBuf::from(value.trim());
            if value.is_absolute() {
                value
            } else {
                git_dir.join(value)
            }
        })
        .map_or_else(
            || git_dir.clone(),
            |path| fs::canonicalize(&path).unwrap_or(path),
        );
    if !inside(&common_dir) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    let mut pending = vec![git_dir.join("objects"), common_dir.join("objects")];
    let mut checked = Vec::new();
    while let Some(objects) = pending.pop() {
        let objects = fs::canonicalize(&objects).unwrap_or(objects);
        if checked.contains(&objects) {
            continue;
        }
        if !inside(&objects) {
            return Err(failure(GitFailureReason::OutsideRoots, ""));
        }
        checked.push(objects.clone());
        if let Some(alternates) = read_git_metadata_bytes(&objects.join("info/alternates"), roots)?
        {
            for alternate in alternate_paths(&alternates) {
                if alternate.starts_with(b"\"") {
                    return Err(failure(GitFailureReason::OutsideRoots, ""));
                }
                let path = PathBuf::from(std::ffi::OsStr::from_bytes(alternate));
                pending.push(if path.is_absolute() {
                    path
                } else {
                    objects.join(path)
                });
            }
        }
    }
    Ok((git_dir, common_dir))
}

/// The copy source must be the root of a checkout of the same repository as `repository`, with
/// its git data inside the registered roots. Runs before anything is read or created.
fn check_copy_source(
    copy_source: &Path,
    common_dir: &Path,
    roots: &[PathBuf],
) -> Result<(), GitFailure> {
    let entry = copy_source.join(".git");
    if fs::symlink_metadata(&entry).is_err() {
        return Err(invalid("copy_source must be a checkout root"));
    }
    let (_, source_common_dir) = checked_git_data(&entry, roots)?;
    if source_common_dir == common_dir {
        Ok(())
    } else {
        Err(invalid("copy_source must belong to the repository"))
    }
}

fn verify_created_worktree(
    destination: &Path,
    common_dir: &Path,
    roots: &[PathBuf],
) -> Result<(), GitFailure> {
    if fs::canonicalize(destination).ok().as_deref() != Some(destination) {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let (_, destination_common_dir) = checked_git_data(&destination.join(".git"), roots)?;
    if destination_common_dir != common_dir {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    Ok(())
}
fn option_like(values: &[&str]) -> bool {
    values.iter().any(|value| value.starts_with('-'))
}
#[allow(clippy::too_many_lines)]
async fn repository(
    directory: &Path,
    guard: &machine_core::RootGuard,
    pinned: bool,
    deadline: Instant,
) -> Result<Repository, GitFailure> {
    let get = |args: &'static [&'static str]| async move {
        if pinned {
            run_pinned(directory, args, deadline).await
        } else {
            run(directory, args, deadline).await
        }
    };
    let top = get(&["rev-parse", "--show-toplevel"]).await;
    if !succeed(&top) {
        return Err(process_failure(&top));
    }
    let gd = get(&["rev-parse", "--path-format=absolute", "--git-dir"]).await;
    if !succeed(&gd) {
        return Err(process_failure(&gd));
    }
    let cd = get(&["rev-parse", "--path-format=absolute", "--git-common-dir"]).await;
    if !succeed(&cd) {
        return Err(process_failure(&cd));
    }
    let worktree = line(&top);
    let git_dir = line(&gd);
    let common_dir = line(&cd);
    let obj = get(&[
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
    ])
    .await;
    if !succeed(&obj) {
        return Err(process_failure(&obj));
    }
    let objects = PathBuf::from(line(&obj));
    for value in [&git_dir, &common_dir] {
        let p = fs::canonicalize(value).unwrap_or_else(|_| PathBuf::from(value));
        if !machine_core::guard::is_inside(guard.roots(), &p) {
            return Err(failure(GitFailureReason::OutsideRoots, ""));
        }
    }
    let objects = fs::canonicalize(&objects).unwrap_or(objects);
    if !machine_core::guard::is_inside(guard.roots(), &objects) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    if let Some(alternates) =
        read_git_metadata_bytes(&objects.join("info/alternates"), guard.roots())?
    {
        for alternate in alternate_paths(&alternates) {
            if alternate.starts_with(b"\"") {
                return Err(failure(GitFailureReason::OutsideRoots, ""));
            }
            let alternate = PathBuf::from(std::ffi::OsStr::from_bytes(alternate));
            let path = if alternate.is_absolute() {
                alternate
            } else {
                objects.join(alternate)
            };
            let path = fs::canonicalize(&path).unwrap_or(path);
            if !machine_core::guard::is_inside(guard.roots(), &path) {
                return Err(failure(GitFailureReason::OutsideRoots, ""));
            }
        }
    }
    let rem = get(&["config", "--null", "--get-regexp", r"^remote\..*\.url$"]).await;
    if rem.timed_out || rem.bounded || rem.status.is_some_and(|c| c != 0 && c != 1) {
        return Err(process_failure(&rem));
    }
    let (branch, head) = if pinned {
        (None, None)
    } else {
        let br = get(&["symbolic-ref", "--short", "--quiet", "HEAD"]).await;
        let hd = get(&["rev-parse", "--verify", "HEAD"]).await;
        if br.timed_out || hd.timed_out || br.bounded || hd.bounded {
            return Err(process_failure(if br.timed_out || br.bounded {
                &br
            } else {
                &hd
            }));
        }
        (
            (br.status == Some(0)).then(|| line(&br)),
            (hd.status == Some(0)).then(|| line(&hd)),
        )
    };
    let main_worktree = if git_dir == common_dir {
        None
    } else {
        let wt = get(&["worktree", "list", "--porcelain", "-z"]).await;
        if !succeed(&wt) {
            return Err(process_failure(&wt));
        }
        let main = text(&wt.stdout)
            .split('\0')
            .find_map(|s| s.strip_prefix("worktree ").map(str::to_owned));
        if main
            .as_ref()
            .is_some_and(|p| !machine_core::guard::is_inside(guard.roots(), Path::new(p)))
        {
            return Err(failure(GitFailureReason::OutsideRoots, ""));
        }
        main
    };
    let worktree = fs::canonicalize(&worktree).unwrap_or_else(|_| PathBuf::from(&worktree));
    if !machine_core::guard::is_inside(guard.roots(), &worktree) {
        return Err(failure(GitFailureReason::OutsideRoots, ""));
    }
    Ok(Repository {
        worktree: worktree.to_string_lossy().into_owned(),
        git_dir,
        common_dir,
        main_worktree,
        remotes: parse_remotes(&text(&rem.stdout)),
        branch,
        head,
    })
}
fn status_fields(value: &str, fields: usize) -> Option<(String, String)> {
    let mut pos = 0;
    for _ in 0..fields {
        pos = value[pos..].find(' ')? + pos + 1;
    }
    Some((value[..2].to_owned(), value[pos..].to_owned()))
}
fn relative(root: &Path, path: &str) -> String {
    let p = Path::new(path);
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .into_owned()
}

struct ParsedStatus {
    counts: ChangeCounts,
    changes: Vec<Change>,
    omitted: u32,
    relative_path: String,
    upstream: Option<String>,
    head: Option<String>,
    branch_ab: Option<String>,
    branch: Option<String>,
}
#[allow(clippy::too_many_lines)]
fn parse_status(data: &str, max: usize, root: &Path, requested: &Path) -> ParsedStatus {
    let mut staged = 0;
    let mut unstaged = 0;
    let mut untracked: u32 = 0;
    let mut conflicted: u32 = 0;
    let mut changes = Vec::new();
    let mut omitted = 0;
    let mut head = None;
    let mut up = None;
    let mut branch = None;
    let mut branch_ab = None;
    let mut records = data.split('\0');
    while let Some(rec) = records.next() {
        if let Some(v) = rec.strip_prefix("# branch.oid ") {
            if v != "(initial)" {
                head = Some(v.to_owned());
            }
        } else if let Some(v) = rec.strip_prefix("# branch.head ") {
            branch = (v != "(detached)").then(|| v.to_owned());
        } else if let Some(v) = rec.strip_prefix("# branch.upstream ") {
            up = Some(v.to_owned());
        } else if let Some(v) = rec.strip_prefix("# branch.ab ") {
            branch_ab = Some(v.to_owned());
        } else if let Some(path) = rec.strip_prefix("? ") {
            untracked += 1;
            push_change(
                &mut changes,
                &mut omitted,
                max,
                Change {
                    status: "??".into(),
                    path: relative(root, path),
                    from: None,
                },
            );
        } else if let Some(v) = rec.strip_prefix("1 ") {
            if let Some((xy, p)) = status_fields(v, 7) {
                staged += usize::from(xy.as_bytes()[0] != b'.');
                unstaged += usize::from(xy.as_bytes()[1] != b'.');
                push_change(
                    &mut changes,
                    &mut omitted,
                    max,
                    Change {
                        status: xy.replace('.', " "),
                        path: relative(root, &p),
                        from: None,
                    },
                );
            }
        } else if let Some(v) = rec.strip_prefix("2 ") {
            if let Some((xy, p)) = status_fields(v, 8) {
                let from = records.next().unwrap_or("");
                staged += usize::from(xy.as_bytes()[0] != b'.');
                unstaged += usize::from(xy.as_bytes()[1] != b'.');
                push_change(
                    &mut changes,
                    &mut omitted,
                    max,
                    Change {
                        status: xy.replace('.', " "),
                        path: relative(root, &p),
                        from: Some(relative(root, from)),
                    },
                );
            }
        } else if let Some(v) = rec.strip_prefix("u ")
            && let Some((xy, p)) = status_fields(v, 9)
        {
            conflicted += 1;
            push_change(
                &mut changes,
                &mut omitted,
                max,
                Change {
                    status: xy,
                    path: relative(root, &p),
                    from: None,
                },
            );
        }
    }
    let rel = requested
        .strip_prefix(root)
        .unwrap_or_else(|_| Path::new(""));
    let rel = rel.to_string_lossy().into_owned();
    ParsedStatus {
        counts: ChangeCounts {
            staged: staged as u32,
            unstaged: unstaged as u32,
            untracked,
            conflicted,
        },
        changes,
        omitted,
        relative_path: rel,
        upstream: up,
        head,
        branch_ab,
        branch,
    }
}
fn push_change(out: &mut Vec<Change>, omitted: &mut u32, max: usize, change: Change) {
    if out.len() < max {
        out.push(change);
    } else {
        *omitted += 1;
    }
}
#[derive(Default)]
struct ParsedWorktree {
    flags: u8,
    path: Option<String>,
    branch: Option<String>,
    head: Option<String>,
}
const PARSED_SEEN: u8 = 1;
const PARSED_LOCKED: u8 = 2;
const PARSED_PRUNABLE: u8 = 4;
const PARSED_MALFORMED: u8 = 8;
fn parse_worktrees(value: &[u8]) -> Vec<ParsedWorktree> {
    let mut out = Vec::new();
    let mut current = ParsedWorktree::default();
    for field in value.split(|byte| *byte == b'\0') {
        if field.is_empty() {
            if current.flags & PARSED_SEEN != 0 {
                out.push(current);
            }
            current = ParsedWorktree::default();
        } else if let Some(value) = field.strip_prefix(b"worktree ") {
            current.flags |= PARSED_SEEN;
            current.path = String::from_utf8(value.to_vec()).ok();
            if current.path.is_none() {
                current.flags |= PARSED_MALFORMED;
            }
        } else if let Some(value) = field.strip_prefix(b"branch ") {
            current.flags |= PARSED_SEEN;
            let Ok(value) = String::from_utf8(value.to_vec()) else {
                current.flags |= PARSED_MALFORMED;
                continue;
            };
            current.branch = Some(
                value
                    .strip_prefix("refs/heads/")
                    .unwrap_or(&value)
                    .to_owned(),
            );
        } else if let Some(value) = field.strip_prefix(b"HEAD ") {
            current.flags |= PARSED_SEEN;
            let Ok(value) = String::from_utf8(value.to_vec()) else {
                current.flags |= PARSED_MALFORMED;
                continue;
            };
            current.head = normalize_head(value);
        } else if field == b"locked" || field.starts_with(b"locked ") {
            current.flags |= PARSED_SEEN | PARSED_LOCKED;
        } else if field == b"prunable" || field.starts_with(b"prunable ") {
            current.flags |= PARSED_SEEN | PARSED_PRUNABLE;
        } else {
            current.flags |= PARSED_SEEN;
        }
    }
    if current.flags & PARSED_SEEN != 0 {
        out.push(current);
    }
    out
}
fn normalize_head(value: String) -> Option<String> {
    (!matches!(value.len(), 40 | 64) || !value.bytes().all(|byte| byte == b'0')).then_some(value)
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FilesystemIdentity {
    device: u64,
    inode: u64,
}
struct GitDirectoryHandle {
    file: fs::File,
    identity: FilesystemIdentity,
}
struct PinnedGitDirectories {
    git_dir: GitDirectoryHandle,
    git_dir_path: PathBuf,
    common_dir: GitDirectoryHandle,
    admin_dir: Option<GitDirectoryHandle>,
}
fn git_directory_handle(file: fs::File) -> Result<GitDirectoryHandle, GitFailure> {
    let metadata = file
        .metadata()
        .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    if !metadata.is_dir() {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    Ok(GitDirectoryHandle {
        identity: FilesystemIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        },
        file,
    })
}
fn open_git_directory(path: &Path) -> Result<GitDirectoryHandle, GitFailure> {
    let fd = rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    git_directory_handle(fs::File::from(fd))
}
impl GitDirectoryHandle {
    fn try_clone(&self) -> Result<Self, GitFailure> {
        Ok(Self {
            file: self
                .file
                .try_clone()
                .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?,
            identity: self.identity,
        })
    }
}
fn pin_git_directories(
    git_dir: &Path,
    common_dir: &Path,
) -> Result<PinnedGitDirectories, GitFailure> {
    let common_dir_handle = open_git_directory(common_dir)?;
    let admin_dir = open_admin_directory(&common_dir_handle)?;
    Ok(PinnedGitDirectories {
        git_dir: open_git_directory(git_dir)?,
        git_dir_path: git_dir.to_path_buf(),
        common_dir: common_dir_handle,
        admin_dir,
    })
}
fn filesystem_identity(path: &Path) -> Result<FilesystemIdentity, GitFailure> {
    let metadata = fs::metadata(path).map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    Ok(FilesystemIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}
fn admin_directory_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}
fn open_admin_directory(
    common_dir: &GitDirectoryHandle,
) -> Result<Option<GitDirectoryHandle>, GitFailure> {
    match openat(
        &common_dir.file,
        "worktrees",
        admin_directory_flags(),
        Mode::empty(),
    ) {
        Ok(fd) => git_directory_handle(fs::File::from(fd)).map(Some),
        Err(Errno::NOENT) => Ok(None),
        Err(_) => Err(failure(GitFailureReason::EntryChanged, "")),
    }
}
fn read_admin_gitdir(
    admin_dir: &fs::File,
    entry_name: &std::ffi::OsStr,
    limit: usize,
) -> Option<Vec<u8>> {
    #[cfg(test)]
    ADMIN_GITDIR_READS.with(|reads| reads.set(reads.get() + 1));
    let entry = openat(
        admin_dir,
        entry_name,
        admin_directory_flags(),
        Mode::empty(),
    )
    .ok()?;
    let file = openat(
        &entry,
        "gitdir",
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .ok()?;
    let stat = fstat(&file).ok()?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return None;
    }
    let mut value = Vec::new();
    fs::File::from(file)
        .take(u64::try_from(limit).ok()?.saturating_add(1))
        .read_to_end(&mut value)
        .ok()?;
    (value.len() <= limit).then_some(value)
}
fn admin_worktrees_partial_from_directory(
    admin_dir: &GitDirectoryHandle,
    listed_linked: usize,
    deadline: Instant,
) -> Result<bool, GitFailure> {
    let Ok(entries) = fs::read_dir(format!("/proc/self/fd/{}", admin_dir.file.as_raw_fd())) else {
        return Ok(true);
    };
    let mut count = 0;
    let mut bytes: usize = 0;
    let mut partial = false;
    for entry in entries {
        if Instant::now() >= deadline {
            return Err(failure(GitFailureReason::TimedOut, ""));
        }
        count += 1;
        if count > WORKTREE_ADMIN_MAX_ENTRIES {
            return Ok(true);
        }
        let Ok(entry) = entry else {
            partial = true;
            continue;
        };
        bytes = bytes.saturating_add(entry.file_name().as_bytes().len());
        if bytes > WORKTREE_ADMIN_MAX_BYTES {
            return Ok(true);
        }
        let remaining = WORKTREE_ADMIN_MAX_BYTES.saturating_sub(bytes);
        let entry_name = entry.file_name();
        let Some(gitdir) = read_admin_gitdir(&admin_dir.file, &entry_name, remaining) else {
            return Ok(true);
        };
        bytes = bytes.saturating_add(gitdir.len());
        if gitdir.iter().all(u8::is_ascii_whitespace) {
            partial = true;
        }
    }
    Ok(partial || count != listed_linked)
}
fn root_snapshot(context: &Context) -> (machine_core::RootGuard, u64) {
    context.guard_with_generation()
}
fn list_deadline() -> Instant {
    Instant::now() + LIST_TIMEOUT
}
enum ListingRootResolution {
    Ready {
        guard: machine_core::RootGuard,
        generation: u64,
        source: machine_core::GuardedPath,
    },
    Failure(GitFailure),
    Refused(RpcStatus),
}
async fn resolve_listing_root(
    context: Context,
    coordinator: listing::ListingCoordinator,
    repository: String,
    deadline: Instant,
) -> ListingRootResolution {
    let operation = coordinator.run_root_blocking(deadline, move || {
        let (guard, generation) = root_snapshot(&context);
        let source = guard.resolve(&repository);
        (guard, generation, source)
    });
    let result = tokio::time::timeout(
        deadline.saturating_duration_since(Instant::now()),
        operation,
    )
    .await;
    match result {
        Ok(Ok((guard, generation, Ok(source)))) => ListingRootResolution::Ready {
            guard,
            generation,
            source,
        },
        Ok(Ok((_, _, Err(status)))) => ListingRootResolution::Refused(status),
        Ok(Err(error)) => ListingRootResolution::Failure(error),
        Err(_) => ListingRootResolution::Failure(failure(GitFailureReason::TimedOut, "")),
    }
}
fn revalidate_listing_source(
    guard: &machine_core::RootGuard,
    source: &Path,
    source_common_dir: &Path,
    pinned: &PinnedGitDirectories,
) -> Result<(), GitFailure> {
    let source_guarded = guard
        .resolve(&source.to_string_lossy())
        .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    if source_guarded.kind != machine_core::PathKind::Directory
        || source_guarded.canonical != source
    {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let source_entry =
        exact_listing_git_entry(source).map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    let Ok((current_git_dir, current_common_dir)) = checked_git_data(&source_entry, guard.roots())
    else {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    };
    if current_common_dir != source_common_dir
        || filesystem_identity(&current_git_dir).ok() != Some(pinned.git_dir.identity)
        || filesystem_identity(&current_common_dir).ok() != Some(pinned.common_dir.identity)
    {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let current_admin_dir = open_admin_directory(&pinned.common_dir)
        .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    let same_admin_identity = match (&pinned.admin_dir, current_admin_dir) {
        (None, None) => true,
        (Some(expected), Some(current)) => expected.identity == current.identity,
        _ => false,
    };
    if !same_admin_identity {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    Ok(())
}
fn exact_listing_git_entry(source: &Path) -> Result<PathBuf, GitFailure> {
    let entry = source.join(".git");
    if fs::metadata(&entry).is_err() {
        return Err(failure(GitFailureReason::NotARepository, ""));
    }
    Ok(entry)
}
fn pin_listing_source(
    guard: &machine_core::RootGuard,
    source: &Path,
) -> Result<(PathBuf, PinnedGitDirectories), GitFailure> {
    let entry = exact_listing_git_entry(source)?;
    let (git_dir, common_dir) = checked_git_data(&entry, guard.roots())?;
    let pinned = pin_git_directories(&git_dir, &common_dir)?;
    Ok((common_dir, pinned))
}
struct ListingClassification<'a> {
    guard: &'a machine_core::RootGuard,
    source: &'a Path,
    source_common_dir: &'a Path,
    admin_directory: Option<&'a GitDirectoryHandle>,
    output: &'a [u8],
    deadline: Instant,
}
fn classify_listing_output(
    input: &ListingClassification<'_>,
) -> Result<(Vec<Worktree>, bool), GitFailure> {
    let (worktrees, partial) = classify_worktrees(
        input.guard,
        input.source,
        input.source_common_dir,
        parse_worktrees(input.output),
    )?;
    let listed_linked = worktrees.len().saturating_sub(1);
    let admin_partial = match input.admin_directory {
        Some(admin_directory) => {
            admin_worktrees_partial_from_directory(admin_directory, listed_linked, input.deadline)?
        }
        None => false,
    };
    let partial = partial || admin_partial;
    Ok((worktrees, partial))
}
async fn list_worktrees_uncached(
    coordinator: listing::ListingCoordinator,
    guard: machine_core::RootGuard,
    source: PathBuf,
    deadline: Instant,
    cancellation: CancellationToken,
) -> Result<listing::ListingSnapshot, GitFailure> {
    let preflight_guard = guard.clone();
    let preflight_source = source.clone();
    let (source_common_dir, pinned) = coordinator
        .run_blocking(deadline, &cancellation, move || {
            pin_listing_source(&preflight_guard, &preflight_source)
        })
        .await??;
    if cancellation.is_cancelled() {
        return Err(failure(GitFailureReason::TimedOut, ""));
    }
    let output = run_listing_cancelled(
        &source,
        &pinned.git_dir_path,
        &["worktree", "list", "--porcelain", "-z"],
        deadline,
        &cancellation,
    )
    .await;
    if !succeed(&output) {
        return Err(process_failure(&output));
    }

    let classify_guard = guard.clone();
    let classify_source = source.clone();
    let classify_common_dir = source_common_dir.clone();
    let classify_admin_directory = pinned
        .admin_dir
        .as_ref()
        .map(GitDirectoryHandle::try_clone)
        .transpose()?;
    let output_stdout = output.stdout;
    let (worktrees, partial) = coordinator
        .run_blocking(deadline, &cancellation, move || {
            classify_listing_output(&ListingClassification {
                guard: &classify_guard,
                source: &classify_source,
                source_common_dir: &classify_common_dir,
                admin_directory: classify_admin_directory.as_ref(),
                output: &output_stdout,
                deadline,
            })
        })
        .await??;
    if worktrees.is_empty() {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let revalidate_guard = guard.clone();
    let revalidate_source = source.clone();
    let revalidate_common_dir = source_common_dir.clone();
    coordinator
        .run_blocking(deadline, &cancellation, move || {
            revalidate_listing_source(
                &revalidate_guard,
                &revalidate_source,
                &revalidate_common_dir,
                &pinned,
            )
        })
        .await??;
    if cancellation.is_cancelled() {
        return Err(failure(GitFailureReason::TimedOut, ""));
    }
    let observed_monotonic = Instant::now();
    let observed = SystemTime::now();
    let expires = observed + listing::SNAPSHOT_TTL;
    Ok(listing::ListingSnapshot {
        value: Worktrees {
            worktrees,
            main_root: source.to_string_lossy().into_owned(),
            observed_at: Some(machine_core::time::timestamp(observed)),
            expires_at: Some(machine_core::time::timestamp(expires)),
            complete: !partial,
        },
        expires: observed_monotonic + listing::SNAPSHOT_TTL,
    })
}
fn classify_worktrees(
    guard: &machine_core::RootGuard,
    source: &Path,
    source_common_dir: &Path,
    parsed_worktrees: Vec<ParsedWorktree>,
) -> Result<(Vec<Worktree>, bool), GitFailure> {
    let mut partial = false;
    let mut worktrees = Vec::new();
    for (index, parsed) in parsed_worktrees.into_iter().enumerate() {
        let Some(path) = parsed.path else {
            if index == 0 {
                return Err(failure(GitFailureReason::EntryChanged, ""));
            }
            partial = true;
            continue;
        };
        if parsed.flags & PARSED_MALFORMED != 0 {
            if index == 0 {
                return Err(failure(GitFailureReason::EntryChanged, ""));
            }
            partial = true;
            continue;
        }
        let mut worktree = Worktree {
            path,
            canonical_path: String::new(),
            branch: parsed.branch,
            head: parsed.head,
            locked: parsed.flags & PARSED_LOCKED != 0,
            prunable: parsed.flags & PARSED_PRUNABLE != 0,
            path_state: WorktreePathState::Unspecified as i32,
        };
        let Some((guarded, canonical_text)) = resolve_worktree_path(guard, &worktree.path, index)?
        else {
            partial = true;
            continue;
        };
        let is_main = index == 0;
        let canonical = &guarded.canonical;
        worktree.canonical_path.clone_from(&canonical_text);
        if is_main && canonical != source {
            return Err(failure(GitFailureReason::EntryChanged, ""));
        }
        if is_main && guarded.kind != machine_core::PathKind::Directory {
            return Err(failure(GitFailureReason::EntryChanged, ""));
        }

        if is_main && guarded.kind != machine_core::PathKind::Missing {
            worktree.path = canonical_text;
        }
        if guarded.kind == machine_core::PathKind::Missing {
            worktree.path_state = WorktreePathState::Missing as i32;
        } else {
            let metadata = checked_git_data(&canonical.join(".git"), guard.roots());
            if is_main {
                let Ok((_, common_dir)) = metadata else {
                    return Err(failure(GitFailureReason::EntryChanged, ""));
                };
                if common_dir != source_common_dir {
                    return Err(failure(GitFailureReason::EntryChanged, ""));
                }
            } else {
                match metadata {
                    Ok((git_dir, common_dir))
                        if common_dir == source_common_dir
                            && linked_metadata_matches(canonical, &git_dir, guard.roots()) =>
                    {
                        worktree.path_state = WorktreePathState::Present as i32;
                    }
                    _ => {
                        partial = true;
                        worktree.path_state = WorktreePathState::Unknown as i32;
                        worktree.branch = None;
                        worktree.head = None;
                    }
                }
            }
        }
        if is_main {
            worktree.path_state = WorktreePathState::Present as i32;
        }
        worktrees.push(worktree);
    }
    Ok((worktrees, partial))
}

fn removal_directory_state(path: &Path) -> WorktreeRemovalInspectionState {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => WorktreeRemovalInspectionState::Present,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            WorktreeRemovalInspectionState::Missing
        }
        Ok(_) | Err(_) => WorktreeRemovalInspectionState::Unknown,
    }
}

async fn inspect_worktree_removal_fresh(
    guard: &machine_core::RootGuard,
    repository: &Path,
    target: &Path,
) -> Result<WorktreeRemovalInspection, GitFailure> {
    let deadline = Instant::now() + LIST_TIMEOUT;
    let (source_common_dir, pinned) = pin_listing_source(guard, repository)?;
    let directory_before = removal_directory_state(target);
    let output = run_mode(
        repository,
        &["worktree", "list", "--porcelain", "-z"],
        deadline,
        GitMode::Listing {
            git_dir: &pinned.git_dir_path,
        },
        None,
    )
    .await;
    if !succeed(&output) {
        return Err(process_failure(&output));
    }
    let parsed = parse_worktrees(&output.stdout);
    if parsed.is_empty() {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let (worktrees, classification_partial) =
        classify_worktrees(guard, repository, &source_common_dir, parsed)?;
    if worktrees.is_empty() {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let listed_linked = worktrees.len().saturating_sub(1);
    let admin_partial = match pinned.admin_dir.as_ref() {
        Some(admin_directory) => {
            admin_worktrees_partial_from_directory(admin_directory, listed_linked, deadline)?
        }
        None => false,
    };
    revalidate_listing_source(guard, repository, &source_common_dir, &pinned)?;
    let directory_after = removal_directory_state(target);
    let state_changed = directory_before != directory_after;
    let complete = !classification_partial && !admin_partial && !state_changed;
    let target_text = target.to_string_lossy();
    let registration_present = worktrees
        .iter()
        .any(|worktree| worktree.canonical_path == target_text);
    let registration_state = if !complete {
        WorktreeRemovalInspectionState::Unknown
    } else if registration_present {
        WorktreeRemovalInspectionState::Present
    } else {
        WorktreeRemovalInspectionState::Missing
    };
    Ok(WorktreeRemovalInspection {
        directory_state: if state_changed {
            WorktreeRemovalInspectionState::Unknown as i32
        } else {
            directory_after as i32
        },
        registration_state: registration_state as i32,
    })
}

fn resolve_worktree_path(
    guard: &machine_core::RootGuard,
    path: &str,
    index: usize,
) -> Result<Option<(machine_core::GuardedPath, String)>, GitFailure> {
    let guarded = match guard.resolve(path) {
        Ok(guarded) => guarded,
        Err(_) if index == 0 => return Err(failure(GitFailureReason::EntryChanged, "")),
        Err(_) => return Ok(None),
    };
    let Some(canonical_text) = guarded.canonical.to_str().map(str::to_owned) else {
        if index == 0 {
            return Err(failure(GitFailureReason::EntryChanged, ""));
        }
        return Ok(None);
    };
    Ok(Some((guarded, canonical_text)))
}
fn resolve_linked_gitdir(git_dir: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let Ok(Some(value)) = read_git_metadata(&git_dir.join("gitdir"), roots) else {
        return None;
    };
    let gitdir = PathBuf::from(value.trim());
    if gitdir.as_os_str().is_empty() {
        return None;
    }
    let gitdir = if gitdir.is_absolute() {
        gitdir
    } else {
        git_dir.join(gitdir)
    };
    if !machine_core::guard::is_inside(roots, &machine_core::guard::normalize(&gitdir)) {
        return None;
    }
    let gitdir = fs::canonicalize(gitdir).ok()?;
    if !machine_core::guard::is_inside(roots, &gitdir) {
        return None;
    }
    Some(gitdir)
}
fn linked_metadata_matches(path: &Path, git_dir: &Path, roots: &[PathBuf]) -> bool {
    let Some(gitdir) = resolve_linked_gitdir(git_dir, roots) else {
        return false;
    };
    let expected = path.join(".git");
    let Ok(expected) = fs::canonicalize(expected) else {
        return false;
    };
    machine_core::guard::is_inside(roots, &expected) && gitdir == expected
}
fn status_failure(error: GitFailure) -> Response<GetStatusResponse> {
    Response::new(GetStatusResponse {
        result: Some(StatusResult::Failure(error)),
    })
}
async fn detect_operation(
    dir: &Path,
    roots: &[PathBuf],
    deadline: Instant,
) -> Result<Option<Operation>, GitFailure> {
    for name in [
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_LOG",
    ] {
        let path = run_pinned(
            dir,
            &["rev-parse", "--path-format=absolute", "--git-path", name],
            deadline,
        )
        .await;
        if !succeed(&path) {
            return Err(process_failure(&path));
        }
        let state_dir = PathBuf::from(line(&path));
        if !state_dir.exists() {
            continue;
        }
        let kind = match name {
            "MERGE_HEAD" => OperationKind::Merge,
            "rebase-apply" if state_dir.join("applying").exists() => OperationKind::Am,
            "rebase-merge" | "rebase-apply" => OperationKind::Rebase,
            "CHERRY_PICK_HEAD" => OperationKind::CherryPick,
            "REVERT_HEAD" => OperationKind::Revert,
            _ => OperationKind::Bisect,
        };
        let (step, total) = match name {
            "rebase-merge" => (
                read_git_metadata(&state_dir.join("msgnum"), roots)?,
                read_git_metadata(&state_dir.join("end"), roots)?,
            ),
            "rebase-apply" if kind == OperationKind::Rebase => (
                read_git_metadata(&state_dir.join("next"), roots)?,
                read_git_metadata(&state_dir.join("last"), roots)?,
            ),
            _ => (None, None),
        };
        return Ok(Some(Operation {
            kind: kind as i32,
            step: step.and_then(|value| value.trim().parse().ok()),
            total: total.and_then(|value| value.trim().parse().ok()),
        }));
    }
    Ok(None)
}

async fn recent_commits(
    dir: &Path,
    head: Option<&str>,
    max_commits: u32,
    deadline: Instant,
) -> Result<Vec<Commit>, GitFailure> {
    let Some(head) = head.filter(|_| max_commits > 0) else {
        return Ok(Vec::new());
    };
    let count = max_commits.min(100);
    let limit = format!("-{count}");
    let output = run_pinned(
        dir,
        &["log", &limit, "--format=%H%x00%s%x00", head],
        deadline,
    )
    .await;
    if !succeed(&output) {
        return Err(process_failure(&output));
    }
    let mut commits = Vec::new();
    let log_text = text(&output.stdout);
    let mut fields = log_text.split('\0');
    while let Some(id) = fields.next() {
        if id.is_empty() {
            continue;
        }
        if let Some(subject) = fields.next() {
            commits.push(Commit {
                id: id.trim_start_matches('\n').to_owned(),
                subject: subject.trim_start_matches('\n').to_owned(),
            });
        }
    }
    Ok(commits)
}

async fn submodule_paths(
    dir: &Path,
    head: Option<&str>,
    deadline: Instant,
) -> Result<Vec<String>, GitFailure> {
    let Some(head) = head else {
        return Ok(Vec::new());
    };
    let spec = format!("{head}:.gitmodules");
    let exists = run_pinned(dir, &["cat-file", "-e", &spec], deadline).await;
    if !succeed(&exists) {
        if exists.timed_out || exists.bounded || exists.status.is_none() {
            return Err(process_failure(&exists));
        }
        if exists.status == Some(1) || text(&exists.stderr).contains("does not exist") {
            return Ok(Vec::new());
        }
        return Err(process_failure(&exists));
    }
    let paths = run_pinned(
        dir,
        &[
            "config",
            "--null",
            "--blob",
            &spec,
            "--no-includes",
            "--get-regexp",
            r"^submodule\..*\.path$",
        ],
        deadline,
    )
    .await;
    if paths.status == Some(1) && !paths.timed_out && !paths.bounded {
        return Ok(Vec::new());
    }
    if !succeed(&paths) {
        return Err(process_failure(&paths));
    }
    Ok(text(&paths.stdout)
        .split('\0')
        .filter_map(|record| record.split_once('\n').map(|(_, value)| value.to_owned()))
        .collect())
}

async fn upstream_status(
    dir: &Path,
    name: String,
    branch_ab: Option<&str>,
    deadline: Instant,
) -> Result<Upstream, GitFailure> {
    let reflog = run_pinned(
        dir,
        &[
            "reflog",
            "show",
            "-1",
            "--date=unix",
            "--format=%gd",
            &name,
            "--",
        ],
        deadline,
    )
    .await;
    if reflog.timed_out || reflog.bounded || reflog.status.is_none() {
        return Err(process_failure(&reflog));
    }
    let updated_at = line(&reflog)
        .rsplit_once("@{")
        .and_then(|(_, t)| t.strip_suffix('}'))
        .and_then(|s| s.parse::<i64>().ok())
        .map(|seconds| Timestamp { seconds, nanos: 0 });
    let Some(branch_ab) = branch_ab else {
        return Ok(Upstream {
            name,
            gone: true,
            ahead: None,
            behind: None,
            updated_at,
        });
    };
    let mut counts = branch_ab.split_whitespace();
    Ok(Upstream {
        name,
        gone: false,
        ahead: counts
            .next()
            .and_then(|value| value.trim_start_matches('+').parse().ok()),
        behind: counts
            .next()
            .and_then(|value| value.trim_start_matches('-').parse().ok()),
        updated_at,
    })
}
#[allow(clippy::too_many_lines)]
#[tonic::async_trait]
impl GitService for Git {
    async fn get_worktree_removal_outcome(
        &self,
        request: Request<GetWorktreeRemovalOutcomeRequest>,
    ) -> Result<Response<GetWorktreeRemovalOutcomeResponse>, RpcStatus> {
        let input = request.into_inner();
        if input.request_id.is_empty() || input.request_id.len() > 256 {
            return Err(RpcStatus::invalid_argument(
                "request_id is required and bounded",
            ));
        }
        let guard = self.context.guard();
        let path = guard.resolve(&input.path)?;
        let canonical = path
            .canonical
            .to_str()
            .ok_or_else(|| RpcStatus::invalid_argument("path must be UTF-8"))?;
        let key = removal_cache_key(&input.request_id, canonical, input.force);
        let result = match self.delete_cache.outcome(&key) {
            CachedOutcome::Unknown | CachedOutcome::Completed(Err(_)) => {
                RemovalOutcome::Unknown(RemovalOutcomeUnknown {})
            }
            CachedOutcome::Pending => RemovalOutcome::Pending(RemovalOutcomePending {}),
            CachedOutcome::Completed(Ok(Ok(()))) => {
                RemovalOutcome::Deleted(machine_protocol::v1::Deleted {})
            }
            CachedOutcome::Completed(Ok(Err(error))) => RemovalOutcome::Failure(error),
        };
        guard.verify_unchanged(&path)?;
        Ok(Response::new(GetWorktreeRemovalOutcomeResponse {
            result: Some(result),
        }))
    }
    async fn inspect_worktree_removal(
        &self,
        request: Request<InspectWorktreeRemovalRequest>,
    ) -> Result<Response<InspectWorktreeRemovalResponse>, RpcStatus> {
        let input = request.into_inner();
        if input.repository.is_empty()
            || input.path.is_empty()
            || option_like(&[&input.repository, &input.path])
        {
            return Ok(Response::new(InspectWorktreeRemovalResponse {
                result: Some(InspectionResult::Failure(invalid(
                    "repository and path are required and must not start with '-'",
                ))),
            }));
        }
        let guard = self.context.guard();
        let repository = guard.resolve(&input.repository)?;
        let target = guard.resolve(&input.path)?;
        if repository.kind != machine_core::PathKind::Directory
            || repository.path != repository.canonical
            || target.path != target.canonical
        {
            return Ok(Response::new(InspectWorktreeRemovalResponse {
                result: Some(InspectionResult::Failure(failure(
                    GitFailureReason::EntryChanged,
                    "",
                ))),
            }));
        }
        let result =
            match inspect_worktree_removal_fresh(&guard, &repository.canonical, &target.canonical)
                .await
            {
                Ok(inspection) => {
                    guard.verify_unchanged(&repository)?;
                    guard.verify_unchanged(&target)?;
                    InspectionResult::Inspection(inspection)
                }
                Err(error) => InspectionResult::Failure(error),
            };
        Ok(Response::new(InspectWorktreeRemovalResponse {
            result: Some(result),
        }))
    }
    async fn get_repository(
        &self,
        request: Request<GetRepositoryRequest>,
    ) -> Result<Response<GetRepositoryResponse>, RpcStatus> {
        let guard = self.context.guard();
        if option_like(&[&request.get_ref().path]) {
            return Ok(Response::new(GetRepositoryResponse {
                result: Some(RepoResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        let path = guard.resolve(&request.get_ref().path)?;
        let entry = nearest_git(&path.canonical, guard.roots());
        let result = if let Some(entry) = entry {
            if let Err(error) = checked_git_data(&entry, guard.roots()) {
                RepoResult::Failure(error)
            } else {
                let dir = entry.parent().unwrap_or(&entry);
                match repository(dir, &guard, false, Instant::now() + DEFAULT_TIMEOUT).await {
                    Ok(repo) => RepoResult::Repository(repo),
                    Err(error) => RepoResult::Failure(error),
                }
            }
        } else {
            RepoResult::Failure(failure(GitFailureReason::NotARepository, ""))
        };
        Ok(Response::new(GetRepositoryResponse {
            result: Some(result),
        }))
    }
    async fn locate_repository(
        &self,
        request: Request<LocateRepositoryRequest>,
    ) -> Result<Response<LocateRepositoryResponse>, RpcStatus> {
        if option_like(&[&request.get_ref().path]) {
            return Ok(Response::new(LocateRepositoryResponse {
                result: Some(LocateResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        let guard = self.context.guard();
        let path = guard.resolve(&request.get_ref().path)?;
        let result = if !path.canonical.is_dir() {
            LocateResult::Failure(failure(GitFailureReason::RootMissing, ""))
        } else if let Some(entry) = nearest_git(&path.canonical, guard.roots()) {
            LocateResult::GitEntry(entry.to_string_lossy().into_owned())
        } else {
            LocateResult::Failure(failure(GitFailureReason::NoRepositoryInRoot, ""))
        };
        Ok(Response::new(LocateRepositoryResponse {
            result: Some(result),
        }))
    }
    #[allow(clippy::if_not_else)]
    async fn get_status(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, RpcStatus> {
        let input = request.into_inner();
        if option_like(&[&input.path, &input.git_entry]) {
            return Ok(Response::new(GetStatusResponse {
                result: Some(StatusResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        let guard = self.context.guard();
        let path = guard.resolve(&input.path)?;
        let max = if input.max_entries == 0 {
            100
        } else {
            input.max_entries as usize
        };
        if max > 1000 {
            return Ok(Response::new(GetStatusResponse {
                result: Some(StatusResult::Failure(invalid(
                    "max_entries must be from 0 to 1000",
                ))),
            }));
        }
        if input.submodules != SubmoduleMode::Unspecified as i32
            && input.submodules != SubmoduleMode::Skip as i32
            && input.submodules != SubmoduleMode::Check as i32
        {
            return Ok(Response::new(GetStatusResponse {
                result: Some(StatusResult::Failure(invalid("invalid submodule mode"))),
            }));
        }
        if !path.canonical.is_dir() {
            return Ok(Response::new(GetStatusResponse {
                result: Some(StatusResult::Failure(failure(
                    GitFailureReason::RootMissing,
                    "",
                ))),
            }));
        }
        let entry = nearest_git(&path.canonical, guard.roots());
        if let Some(entry) = entry.as_ref() {
            if input.git_entry.is_empty() || Path::new(&input.git_entry) != entry {
                return Ok(Response::new(GetStatusResponse {
                    result: Some(StatusResult::Failure(failure(
                        GitFailureReason::EntryChanged,
                        "",
                    ))),
                }));
            }
            if let Err(error) = checked_git_data(entry, guard.roots()) {
                return Ok(Response::new(GetStatusResponse {
                    result: Some(StatusResult::Failure(error)),
                }));
            }
        }
        let result = if let Some(entry) = entry {
            let dir = entry.parent().unwrap_or(&entry);
            let deadline = Instant::now() + DEFAULT_TIMEOUT;
            match repository(dir, &guard, true, deadline).await {
                Err(e) => StatusResult::Failure(e),
                Ok(mut repo) => {
                    let ignore = if input.submodules == SubmoduleMode::Check as i32 {
                        "--ignore-submodules=none"
                    } else {
                        "--ignore-submodules=all"
                    };
                    let out = run_pinned(
                        dir,
                        &[
                            "status",
                            "--porcelain=v2",
                            "--branch",
                            "-z",
                            "--untracked-files=normal",
                            ignore,
                        ],
                        deadline,
                    )
                    .await;
                    if !succeed(&out) {
                        StatusResult::Failure(process_failure(&out))
                    } else {
                        let status_text = text(&out.stdout);
                        let ParsedStatus {
                            counts,
                            changes,
                            omitted,
                            relative_path,
                            upstream: up,
                            head,
                            branch_ab,
                            branch,
                        } = parse_status(
                            &status_text,
                            max,
                            Path::new(&repo.worktree),
                            &path.canonical,
                        );
                        repo.head.clone_from(&head);
                        repo.branch = branch;
                        let upstream = if let Some(name) = up.filter(|name| !name.starts_with('-'))
                        {
                            match upstream_status(dir, name, branch_ab.as_deref(), deadline).await {
                                Ok(upstream) => Some(upstream),
                                Err(error) => return Ok(status_failure(error)),
                            }
                        } else {
                            None
                        };
                        let operation = match detect_operation(dir, guard.roots(), deadline).await {
                            Ok(operation) => operation,
                            Err(error) => return Ok(status_failure(error)),
                        };
                        let commits =
                            match recent_commits(dir, head.as_deref(), input.max_commits, deadline)
                                .await
                            {
                                Ok(commits) => commits,
                                Err(error) => return Ok(status_failure(error)),
                            };
                        let submodules = match submodule_paths(dir, head.as_deref(), deadline).await
                        {
                            Ok(paths) => paths,
                            Err(error) => return Ok(status_failure(error)),
                        };
                        StatusResult::Status(Status {
                            repository: Some(repo),
                            relative_path,
                            upstream,
                            operation,
                            counts: Some(counts),
                            changes,
                            omitted,
                            submodules,
                            commits,
                        })
                    }
                }
            }
        } else {
            StatusResult::Failure(failure(
                if input.git_entry.is_empty() {
                    GitFailureReason::NotARepository
                } else {
                    GitFailureReason::EntryChanged
                },
                "",
            ))
        };
        Ok(Response::new(GetStatusResponse {
            result: Some(result),
        }))
    }
    async fn create_worktree(
        &self,
        request: Request<CreateWorktreeRequest>,
    ) -> Result<Response<CreateWorktreeResponse>, RpcStatus> {
        let input = request.into_inner();
        if input.request_id.is_empty() {
            return Ok(Response::new(CreateWorktreeResponse {
                result: Some(CreateResult::Failure(invalid("request_id is required"))),
            }));
        }
        if option_like(&[
            &input.repository,
            &input.branch,
            input.base.as_deref().unwrap_or(""),
            &input.path,
            &input.copy_source,
        ]) {
            return Ok(Response::new(CreateWorktreeResponse {
                result: Some(CreateResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        if input.copy_source.is_empty() {
            return Ok(Response::new(CreateWorktreeResponse {
                result: Some(CreateResult::Failure(invalid("copy_source is required"))),
            }));
        }
        let source_use = match parse_creation_ack(input.source_use.as_ref(), "source_use") {
            Ok(ack) => ack,
            Err(error) => {
                return Ok(Response::new(CreateWorktreeResponse {
                    result: Some(CreateResult::Failure(error)),
                }));
            }
        };
        let copy_source_use =
            match parse_creation_ack(input.copy_source_use.as_ref(), "copy_source_use") {
                Ok(ack) => ack,
                Err(error) => {
                    return Ok(Response::new(CreateWorktreeResponse {
                        result: Some(CreateResult::Failure(error)),
                    }));
                }
            };
        let destination_use =
            match parse_creation_ack(input.destination_use.as_ref(), "destination_use") {
                Ok(ack) => ack,
                Err(error) => {
                    return Ok(Response::new(CreateWorktreeResponse {
                        result: Some(CreateResult::Failure(error)),
                    }));
                }
            };
        let guard = self.context.guard();
        let source = guard.resolve(&input.repository)?;
        let copy_source = guard.resolve(&input.copy_source)?;
        let directory = guard.resolve(&input.path)?;
        if !validate_branch(&input.branch) {
            return Ok(Response::new(CreateWorktreeResponse {
                result: Some(CreateResult::Failure(invalid(
                    "branch must be a valid git branch name",
                ))),
            }));
        }
        let branch = input.branch;
        let base = input.base;
        let src = source.canonical;
        let copy = copy_source.canonical;
        let dst = directory.canonical.clone();
        let Some(dest) = dst.to_str().map(str::to_owned) else {
            return Ok(Response::new(CreateWorktreeResponse {
                result: Some(CreateResult::Failure(invalid(
                    "worktree path must be valid UTF-8",
                ))),
            }));
        };
        let destination = directory.path.clone();
        let source_requested = input.repository.clone();
        let copy_source_requested = input.copy_source.clone();
        let destination_requested = input.path.clone();
        let requested = PathBuf::from(&input.path);
        let cache_branch = branch.clone();
        let mutation_listings = self.listings.clone();
        let execution_paths = self.context.execution_paths.clone();
        let context = self.context.clone();
        let result = self
            .create_cache
            .run(&input.request_id, move || {
                let mutation_listings = mutation_listings.clone();
                async move {
                    mutation_listings.invalidate_all().await;
                    let result = async {
                        let effect_guard = context.guard();
                        execution_paths
                            .verify_use_for_path(source_use, &effect_guard, &source_requested)
                            .map_err(creation_refusal)?;
                        execution_paths
                            .verify_use_for_path(
                                copy_source_use,
                                &effect_guard,
                                &copy_source_requested,
                            )
                            .map_err(creation_refusal)?;
                        execution_paths
                            .verify_file_use_for_path(
                                destination_use,
                                &effect_guard,
                                &destination_requested,
                            )
                            .map_err(creation_refusal)?;
                        let roots = effect_guard.roots().to_vec();
                        let Some(entry) = nearest_git(&src, &roots) else {
                            return Err(failure(GitFailureReason::NotARepository, ""));
                        };
                        let (_, common_dir) = checked_git_data(&entry, &roots)?;
                        check_copy_source(&copy, &common_dir, &roots)?;
                        match fs::symlink_metadata(&destination) {
                            Ok(_) => return Err(invalid("worktree destination already exists")),
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                            Err(_) => {
                                return Err(invalid("worktree destination cannot be inspected"));
                            }
                        }
                        let deadline = Instant::now() + Duration::from_secs(120);
                        repository(&src, &effect_guard, true, deadline).await?;
                        // Create the checkout detached first. The branch ref is created only after this
                        // succeeds, so a failed checkout cannot leave a ref that this request must guess
                        // ownership of.
                        let mut args = vec![
                            std::ffi::OsString::from("worktree"),
                            std::ffi::OsString::from("add"),
                            std::ffi::OsString::from("--detach"),
                            std::ffi::OsString::from("--end-of-options"),
                        ];
                        args.push(dst.as_os_str().to_os_string());
                        if let Some(ref b) = base {
                            args.push(std::ffi::OsString::from(b));
                        }
                        let out = run_os(&src, &args, deadline).await;
                        if !succeed(&out) {
                            return Err(process_failure(&out));
                        }
                        verify_created_worktree(&dst, &common_dir, &roots)?;
                        let switch_args = vec![
                            std::ffi::OsString::from("-C"),
                            dst.as_os_str().to_os_string(),
                            std::ffi::OsString::from("switch"),
                            std::ffi::OsString::from("--no-track"),
                            std::ffi::OsString::from("--create"),
                            std::ffi::OsString::from(cache_branch.as_str()),
                            std::ffi::OsString::from("--"),
                        ];
                        let switched = run_os(&src, &switch_args, deadline).await;
                        if !succeed(&switched) {
                            // The detached checkout is ours; remove only that worktree. Never delete the
                            // branch ref because another process may have created or advanced it.
                            let remove_args = vec![
                                std::ffi::OsString::from("worktree"),
                                std::ffi::OsString::from("remove"),
                                std::ffi::OsString::from("--end-of-options"),
                                dst.as_os_str().to_os_string(),
                            ];
                            if verify_created_worktree(&dst, &common_dir, &roots).is_ok() {
                                let _ =
                                    run_os(&src, &remove_args, Instant::now() + DEFAULT_TIMEOUT)
                                        .await;
                            }
                            return Err(process_failure(&switched));
                        }
                        include::seed(&copy, &requested, deadline)
                            .await
                            .map_err(include::SeedError::into_failure)?;
                        let head_args = vec![
                            std::ffi::OsString::from("-C"),
                            dst.as_os_str().to_os_string(),
                            std::ffi::OsString::from("rev-parse"),
                            std::ffi::OsString::from("--verify"),
                            std::ffi::OsString::from("HEAD"),
                        ];
                        let hd = run_os(&src, &head_args, deadline).await;
                        Ok(Worktree {
                            path: dest,
                            canonical_path: dst.to_string_lossy().into_owned(),
                            branch: Some(cache_branch),
                            head: succeed(&hd).then(|| line(&hd)),
                            locked: false,
                            prunable: false,
                            path_state: WorktreePathState::Unspecified as i32,
                        })
                    }
                    .await;
                    mutation_listings.invalidate_all().await;
                    result
                }
            })
            .await
            .map_err(|_| RpcStatus::internal("idempotent work panicked"))?;
        if result.is_ok() {
            guard.verify_unchanged(&directory)?;
        }
        let result = match result {
            Ok(mut w) => {
                w.path = root_result(&guard, w.path)?;
                CreateResult::Worktree(w)
            }
            Err(e) => CreateResult::Failure(e),
        };
        Ok(Response::new(CreateWorktreeResponse {
            result: Some(result),
        }))
    }
    #[allow(clippy::if_not_else)]
    async fn list_worktrees(
        &self,
        request: Request<ListWorktreesRequest>,
    ) -> Result<Response<ListWorktreesResponse>, RpcStatus> {
        if option_like(&[&request.get_ref().repository]) {
            return Ok(Response::new(ListWorktreesResponse {
                result: Some(ListResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        let deadline = list_deadline();
        let root = resolve_listing_root(
            self.context.clone(),
            self.listings.clone(),
            request.get_ref().repository.clone(),
            deadline,
        )
        .await;
        let (guard, generation, source) = match root {
            ListingRootResolution::Ready {
                guard,
                generation,
                source,
            } => (guard, generation, source),
            ListingRootResolution::Failure(error) => {
                return Ok(Response::new(ListWorktreesResponse {
                    result: Some(ListResult::Failure(error)),
                }));
            }
            ListingRootResolution::Refused(status) => return Err(status),
        };
        let key = listing::ListingKey {
            generation,
            source: source.canonical.clone(),
        };
        let operation_guard = guard.clone();
        let operation_source = source.canonical.clone();
        let operation_coordinator = self.listings.clone();
        let read = self
            .listings
            .subscribe(key, move |cancellation| {
                Box::pin(list_worktrees_uncached(
                    operation_coordinator,
                    operation_guard,
                    operation_source,
                    deadline,
                    cancellation,
                ))
            })
            .await;
        let result = match read {
            Err(error) => ListResult::Failure(error),
            Ok(listing::ListingRead::Cached(worktrees)) => ListResult::Worktrees(worktrees),
            Ok(listing::ListingRead::Shared(subscription)) => {
                match subscription.wait_until(deadline).await {
                    Ok(worktrees) => ListResult::Worktrees(worktrees),
                    Err(error) => ListResult::Failure(error),
                }
            }
        };
        Ok(Response::new(ListWorktreesResponse {
            result: Some(result),
        }))
    }
    async fn delete_worktree(
        &self,
        request: Request<DeleteWorktreeRequest>,
    ) -> Result<Response<DeleteWorktreeResponse>, RpcStatus> {
        let input = request.into_inner();
        if input.request_id.is_empty() || input.request_id.len() > 256 {
            return Ok(Response::new(DeleteWorktreeResponse {
                result: Some(DeleteResult::Failure(invalid(
                    "request_id is required and bounded",
                ))),
            }));
        }
        if option_like(&[&input.path]) {
            return Ok(Response::new(DeleteWorktreeResponse {
                result: Some(DeleteResult::Failure(invalid(
                    "caller values must not start with '-'",
                ))),
            }));
        }
        let acknowledgement = input
            .removal_guard
            .as_ref()
            .ok_or_else(|| RpcStatus::failed_precondition("prepared removal guard is required"))?;
        let epoch = uuid::Uuid::parse_str(&acknowledgement.epoch)
            .map_err(|_| RpcStatus::invalid_argument("invalid removal guard"))?;
        let evidence_id = uuid::Uuid::parse_str(&acknowledgement.evidence_id)
            .map_err(|_| RpcStatus::invalid_argument("invalid removal guard"))?;
        let ack = machine_core::ExecutionPathAck::from_parts(epoch, evidence_id);
        let guard = self.context.guard();
        let path = guard.resolve(&input.path)?;
        let p = path.canonical.clone();
        let mutation_listings = self.listings.clone();
        let canonical = p
            .to_str()
            .ok_or_else(|| RpcStatus::invalid_argument("path must be UTF-8"))?
            .to_owned();
        let key = removal_cache_key(&input.request_id, &canonical, input.force);
        let execution_paths = self.context.execution_paths.clone();
        let context = self.context.clone();
        let result = self
            .delete_cache
            .run(&key, move || {
                let mutation_listings = mutation_listings.clone();
                async move {
                    mutation_listings.invalidate_all().await;
                    let result = async {
                        let effect_guard = context.guard();
                        let roots = effect_guard.roots().to_vec();
                        execution_paths
                            .verify_removal_for_path(&machine_core::RemovalVerificationRequest {
                                operation_id: &input.request_id,
                                ack,
                                guard: &effect_guard,
                                path: &canonical,
                                force: input.force,
                            })
                            .map_err(removal_refusal)?;
                        let Some(entry) = nearest_git(&p, &roots) else {
                            return Err(failure(GitFailureReason::NotARepository, ""));
                        };
                        checked_git_data(&entry, &roots)?;
                        let mut args = vec![
                            std::ffi::OsString::from("worktree"),
                            std::ffi::OsString::from("remove"),
                        ];
                        if input.force {
                            args.push(std::ffi::OsString::from("--force"));
                        }
                        args.push(std::ffi::OsString::from("--end-of-options"));
                        args.push(p.as_os_str().to_os_string());
                        let out =
                            run_os(&p, &args, Instant::now() + Duration::from_secs(120)).await;
                        if succeed(&out) {
                            Ok(())
                        } else {
                            Err(process_failure(&out))
                        }
                    }
                    .await;
                    mutation_listings.invalidate_all().await;
                    result
                }
            })
            .await
            .map_err(|_| RpcStatus::internal("idempotent work panicked"))?;
        if result.is_ok() {
            self.context.guard().verify_unchanged(&path)?;
        }
        Ok(Response::new(DeleteWorktreeResponse {
            result: Some(match result {
                Ok(()) => DeleteResult::Deleted(machine_protocol::v1::Deleted {}),
                Err(e) => DeleteResult::Failure(e),
            }),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        os::unix::{ffi::OsStringExt, fs::PermissionsExt},
        sync::Arc,
    };

    pub static PATH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    static FIXTURE_HOME: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();

    #[tokio::test]
    async fn queued_deletion_rechecks_revoked_root_policy() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        let id = uuid::Uuid::new_v4().to_string();
        let path = target.to_str().unwrap();
        let ack = git
            .context
            .execution_paths
            .prepare_removal(&id, &git.context.guard(), path, false)
            .unwrap();
        let request = DeleteWorktreeRequest {
            request_id: id,
            path: path.into(),
            force: false,
            removal_guard: Some(machine_protocol::v1::ExecutionPathAck {
                epoch: ack.epoch().to_string(),
                evidence_id: ack.evidence_id().to_string(),
            }),
        };
        let mut operation = Box::pin(git.delete_worktree(Request::new(request)));
        let mut poll_context = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(std::future::Future::poll(operation.as_mut(), &mut poll_context).is_pending());
        fs::write(git.context.config_dir.join("config.toml"), "paths = []\n").unwrap();
        let response = operation.await.unwrap().into_inner();
        assert!(matches!(response.result, Some(DeleteResult::Failure(_))));
        assert!(target.exists());
        assert!(repository.join(".git/worktrees").exists());
    }

    #[tokio::test]
    async fn deletion_requires_a_prepared_guard_before_running_git() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let result = git
            .delete_worktree(Request::new(DeleteWorktreeRequest {
                request_id: uuid::Uuid::new_v4().to_string(),
                path: repository.to_str().unwrap().into(),
                force: true,
                removal_guard: None,
            }))
            .await;
        assert!(result.is_err_and(|error| error.code() == tonic::Code::FailedPrecondition));
        assert!(repository.exists());
    }

    #[tokio::test]
    async fn create_worktree_requires_three_execution_path_acknowledgements() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let destination = repository.parent().unwrap().join("missing-proof");
        let response = git
            .create_worktree(Request::new(CreateWorktreeRequest {
                request_id: "missing-create-proofs".into(),
                repository: repository.to_string_lossy().into_owned(),
                branch: "missing-create-proofs".into(),
                base: None,
                path: destination.to_string_lossy().into_owned(),
                copy_source: repository.to_string_lossy().into_owned(),
                source_use: None,
                copy_source_use: None,
                destination_use: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert!(matches!(response.result, Some(CreateResult::Failure(_))));
        assert!(!destination.exists());
    }

    #[tokio::test]
    async fn create_worktree_refuses_an_acknowledgement_for_another_path() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let destination = repository.parent().unwrap().join("wrong-proof");
        let mut request = prepared_create_request(
            &git,
            "wrong-create-proof",
            &repository,
            &repository,
            &destination,
            "wrong-create-proof",
        );
        let other_repository = repository.parent().unwrap().join("other-repository");
        fs::create_dir(&other_repository).unwrap();
        request.repository = other_repository.to_string_lossy().into_owned();

        let response = git
            .create_worktree(Request::new(request))
            .await
            .unwrap()
            .into_inner();

        assert!(matches!(response.result, Some(CreateResult::Failure(_))));
        assert!(!destination.exists());
    }

    #[tokio::test]
    async fn create_worktree_accepts_matching_path_uses_and_copies_files() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        fs::write(repository.join(".git/info/exclude"), ".env\n").unwrap();
        fs::write(repository.join(".worktreeinclude"), ".env\n").unwrap();
        fs::write(repository.join(".env"), "SECRET=copy\n").unwrap();
        let destination = repository.parent().unwrap().join("matching-proof");
        let response = git
            .create_worktree(Request::new(prepared_create_request(
                &git,
                "matching-create-proof",
                &repository,
                &repository,
                &destination,
                "matching-create-proof",
            )))
            .await
            .unwrap()
            .into_inner();

        assert!(matches!(response.result, Some(CreateResult::Worktree(_))));
        assert_eq!(
            fs::read_to_string(destination.join(".env")).unwrap(),
            "SECRET=copy\n"
        );
    }

    #[tokio::test]
    async fn removal_outcome_is_bound_and_read_only() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let path = repository.to_str().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let read = |request_id: String, force| GetWorktreeRemovalOutcomeRequest {
            request_id,
            path: path.into(),
            force,
        };
        let outcome = git
            .get_worktree_removal_outcome(Request::new(read(id.clone(), false)))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(outcome.result, Some(RemovalOutcome::Unknown(_))));
        let key = removal_cache_key(&id, path, false);
        git.delete_cache
            .run(&key, || async { Ok(()) })
            .await
            .unwrap()
            .unwrap();
        let known = git
            .get_worktree_removal_outcome(Request::new(read(id.clone(), false)))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(known.result, Some(RemovalOutcome::Deleted(_))));
        let mismatch = git
            .get_worktree_removal_outcome(Request::new(read(id, true)))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(mismatch.result, Some(RemovalOutcome::Unknown(_))));
        assert!(repository.exists());
    }

    #[tokio::test]
    async fn fresh_removal_inspection_reports_an_intact_worktree() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        let admin = fs::read_dir(repository.join(".git/worktrees"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .next()
            .unwrap();
        let admin_gitdir = fs::read(admin.join("gitdir")).unwrap();
        let target_was_directory = fs::metadata(&target).unwrap().is_dir();
        let response = git
            .inspect_worktree_removal(Request::new(
                machine_protocol::v1::InspectWorktreeRemovalRequest {
                    repository: repository.to_string_lossy().into_owned(),
                    path: target.to_string_lossy().into_owned(),
                },
            ))
            .await
            .unwrap();
        let inspection = response.into_inner();
        assert!(matches!(
            inspection.result,
            Some(InspectionResult::Inspection(_))
        ));
        assert_eq!(fs::read(admin.join("gitdir")).unwrap(), admin_gitdir);
        assert_eq!(
            fs::metadata(&target).unwrap().is_dir(),
            target_was_directory
        );
    }

    #[tokio::test]
    async fn fresh_removal_inspection_reports_fully_removed_worktree() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "remove", "--force"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        let inspection = git
            .inspect_worktree_removal(Request::new(InspectWorktreeRemovalRequest {
                repository: repository.to_string_lossy().into_owned(),
                path: target.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(InspectionResult::Inspection(inspection)) = inspection.result else {
            panic!("expected a removal inspection");
        };
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.directory_state).unwrap(),
            WorktreeRemovalInspectionState::Missing
        );
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.registration_state).unwrap(),
            WorktreeRemovalInspectionState::Missing
        );
    }

    #[tokio::test]
    async fn fresh_removal_inspection_reports_surviving_directory_without_registration() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        let admin = fs::read_dir(repository.join(".git/worktrees"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .next()
            .unwrap();
        fs::remove_dir_all(admin).unwrap();
        let inspection = git
            .inspect_worktree_removal(Request::new(InspectWorktreeRemovalRequest {
                repository: repository.to_string_lossy().into_owned(),
                path: target.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(InspectionResult::Inspection(inspection)) = inspection.result else {
            panic!("expected a removal inspection");
        };
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.directory_state).unwrap(),
            WorktreeRemovalInspectionState::Present
        );
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.registration_state).unwrap(),
            WorktreeRemovalInspectionState::Missing
        );
    }

    #[tokio::test]
    async fn fresh_removal_inspection_reports_registration_without_directory() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        fs::remove_dir_all(&target).unwrap();
        let inspection = git
            .inspect_worktree_removal(Request::new(InspectWorktreeRemovalRequest {
                repository: repository.to_string_lossy().into_owned(),
                path: target.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(InspectionResult::Inspection(inspection)) = inspection.result else {
            panic!("expected a removal inspection");
        };
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.directory_state).unwrap(),
            WorktreeRemovalInspectionState::Missing
        );
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.registration_state).unwrap(),
            WorktreeRemovalInspectionState::Present
        );
    }

    #[tokio::test]
    async fn fresh_removal_inspection_keeps_registration_unknown_on_partial_admin_data() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        let admin = fs::read_dir(repository.join(".git/worktrees"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .next()
            .unwrap();
        fs::write(admin.join("gitdir"), []).unwrap();
        let inspection = git
            .inspect_worktree_removal(Request::new(InspectWorktreeRemovalRequest {
                repository: repository.to_string_lossy().into_owned(),
                path: target.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(InspectionResult::Inspection(inspection)) = inspection.result else {
            panic!("expected a removal inspection");
        };
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.directory_state).unwrap(),
            WorktreeRemovalInspectionState::Present
        );
        assert_eq!(
            WorktreeRemovalInspectionState::try_from(inspection.registration_state).unwrap(),
            WorktreeRemovalInspectionState::Unknown
        );
    }

    #[tokio::test]
    async fn receipt_reports_pending_then_failure_without_replaying_work() {
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let path = repository.to_str().unwrap().to_owned();
        let id = uuid::Uuid::new_v4().to_string();
        let key = removal_cache_key(&id, &path, false);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = tokio::sync::oneshot::channel();
        let task_git = git.clone();
        let task = tokio::spawn(async move {
            task_git
                .delete_cache
                .run(&key, || async move {
                    started_tx.send(()).unwrap();
                    finish_rx.await.unwrap();
                    Err(invalid("fixture failure"))
                })
                .await
                .unwrap()
        });
        started_rx.await.unwrap();
        let request = GetWorktreeRemovalOutcomeRequest {
            request_id: id,
            path,
            force: false,
        };
        let pending = git
            .get_worktree_removal_outcome(Request::new(request.clone()))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(pending.result, Some(RemovalOutcome::Pending(_))));
        finish_tx.send(()).unwrap();
        assert!(task.await.unwrap().is_err());
        let failed = git
            .get_worktree_removal_outcome(Request::new(request))
            .await
            .unwrap()
            .into_inner();
        assert!(
            matches!(failed.result, Some(RemovalOutcome::Failure(error)) if error.message == "fixture failure")
        );
        assert!(repository.exists());
    }

    #[tokio::test]
    async fn guarded_force_removes_dirty_worktree_and_retains_branch() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let target = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["worktree", "add", "-qb", "retained"])
                .arg(&target)
                .status()
                .unwrap()
                .success()
        );
        fs::write(target.join("untracked.txt"), "discarded").unwrap();
        let path = target.to_str().unwrap();
        let request = prepared_removal_request(&git, &target, true);
        let id = request.request_id.clone();
        let mut wrong_force = request.clone();
        wrong_force.force = false;
        let refused = git
            .delete_worktree(Request::new(wrong_force))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(refused.result, Some(DeleteResult::Failure(_))));
        assert!(target.join("untracked.txt").exists());
        let mut wrong_id = request.clone();
        wrong_id.request_id = uuid::Uuid::new_v4().to_string();
        let refused = git
            .delete_worktree(Request::new(wrong_id))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(refused.result, Some(DeleteResult::Failure(_))));
        assert!(target.join("untracked.txt").exists());
        let result = git
            .delete_worktree(Request::new(request.clone()))
            .await
            .unwrap()
            .into_inner();
        assert!(
            matches!(result.result, Some(DeleteResult::Deleted(_))),
            "{result:?}"
        );
        assert!(!target.exists());
        assert!(
            fixture_git()
                .current_dir(&repository)
                .args(["show-ref", "--verify", "refs/heads/retained"])
                .output()
                .unwrap()
                .status
                .success()
        );
        let replay = git
            .delete_worktree(Request::new(request))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(replay.result, Some(DeleteResult::Deleted(_))));
        let receipt = git
            .get_worktree_removal_outcome(Request::new(GetWorktreeRemovalOutcomeRequest {
                request_id: id,
                path: path.into(),
                force: true,
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(receipt.result, Some(RemovalOutcome::Deleted(_))));
    }

    fn prepared_removal_request(git: &Git, target: &Path, force: bool) -> DeleteWorktreeRequest {
        let id = uuid::Uuid::new_v4().to_string();
        let path = target.to_str().unwrap();
        let ack = git
            .context
            .execution_paths
            .prepare_removal(&id, &git.context.guard(), path, force)
            .unwrap();
        DeleteWorktreeRequest {
            request_id: id,
            path: path.into(),
            force,
            removal_guard: Some(machine_protocol::v1::ExecutionPathAck {
                epoch: ack.epoch().to_string(),
                evidence_id: ack.evidence_id().to_string(),
            }),
        }
    }

    fn prepared_create_request(
        git: &Git,
        request_id: &str,
        repository: &Path,
        copy_source: &Path,
        destination: &Path,
        branch: &str,
    ) -> CreateWorktreeRequest {
        let guard = git.context.guard();
        let source_use = git
            .context
            .execution_paths
            .register_use(
                &format!("{request_id}-source"),
                &guard,
                repository.to_str().unwrap(),
            )
            .unwrap();
        let copy_source_use = git
            .context
            .execution_paths
            .register_use(
                &format!("{request_id}-copy"),
                &guard,
                copy_source.to_str().unwrap(),
            )
            .unwrap();
        let destination_use = git
            .context
            .execution_paths
            .register_file_use(
                &format!("{request_id}-destination"),
                &guard,
                destination.to_str().unwrap(),
            )
            .unwrap();

        CreateWorktreeRequest {
            request_id: request_id.into(),
            repository: repository.to_string_lossy().into_owned(),
            branch: branch.into(),
            base: None,
            path: destination.to_string_lossy().into_owned(),
            copy_source: copy_source.to_string_lossy().into_owned(),
            source_use: Some(machine_protocol::v1::ExecutionPathAck {
                epoch: source_use.epoch().to_string(),
                evidence_id: source_use.evidence_id().to_string(),
            }),
            copy_source_use: Some(machine_protocol::v1::ExecutionPathAck {
                epoch: copy_source_use.epoch().to_string(),
                evidence_id: copy_source_use.evidence_id().to_string(),
            }),
            destination_use: Some(machine_protocol::v1::ExecutionPathAck {
                epoch: destination_use.epoch().to_string(),
                evidence_id: destination_use.evidence_id().to_string(),
            }),
        }
    }

    fn fixture_git() -> std::process::Command {
        let mut command = std::process::Command::new("git");
        let home = FIXTURE_HOME.get_or_init(|| tempfile::tempdir().unwrap());
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", home.path())
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
        command
    }

    fn inventory_git_fixture(temp: &tempfile::TempDir) -> (Arc<Git>, PathBuf) {
        inventory_git_fixture_at(temp, &temp.path().join("allowed"))
    }

    fn inventory_git_fixture_at(temp: &tempfile::TempDir, root: &Path) -> (Arc<Git>, PathBuf) {
        let repository = root.join("repo");
        fs::create_dir_all(root).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_file = config_dir.join("config.toml");
        fs::write(
            &config_file,
            format!("paths = [\"{}/**\"]\n", root.display()),
        )
        .unwrap();
        let config = machine_core::ConfigHandle::open(config_file).unwrap();
        let git = Arc::new(Git {
            context: Context {
                config: Arc::new(config),
                execution_paths: Arc::new(machine_core::ExecutionPathRegistry::new()),
                state_dir: temp.path().join("state"),
                config_dir,
            },
            create_cache: IdempotencyCache::default(),
            delete_cache: IdempotencyCache::default(),
            listings: listing::ListingCoordinator::default(),
        });
        (git, repository)
    }

    fn commit_fixture(repository: &Path) {
        fs::write(repository.join("README.md"), "initial\n").unwrap();
        for args in [
            vec!["config", "user.name", "Test"],
            vec!["config", "user.email", "test@example.invalid"],
            vec!["add", "README.md"],
            vec!["commit", "-qm", "initial"],
        ] {
            assert!(
                fixture_git()
                    .arg("-C")
                    .arg(repository)
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
    }

    fn install_git_marker(temp: &tempfile::TempDir) -> (PathBuf, PathBuf) {
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let marker = temp.path().join("git-started");
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!("#!/bin/sh\n: > '{}'\nexit 1\n", marker.display()),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        (bin, marker)
    }

    fn install_git_capture(temp: &tempfile::TempDir) -> (PathBuf, PathBuf) {
        let bin = temp.path().join("capture-bin");
        let output = temp.path().join("git-output");
        fs::create_dir_all(&bin).unwrap();
        let real_git = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|directory| directory.join("git"))
            .find(|candidate| candidate.is_file())
            .unwrap();
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\n'{}' \"$@\" > '{}' 2>&1\n",
                real_git.display(),
                output.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        (bin, output)
    }

    #[test]
    fn fixture_git_ignores_inherited_repository_environment() {
        let temp = tempfile::tempdir().unwrap();
        let poison_git_dir = temp.path().join("poison-git");
        let poison_work_tree = temp.path().join("poison-worktree");
        fs::create_dir(&poison_git_dir).unwrap();
        fs::create_dir(&poison_work_tree).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("GIT_DIR", &poison_git_dir)
            .env("GIT_WORK_TREE", &poison_work_tree)
            .env("RUST_TEST_THREADS", "1")
            .args([
                "tests::listing_succeeds_when_parent_path_contains_colon",
                "--exact",
                "--nocapture",
            ])
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("listing_succeeds_when_parent_path_contains_colon"),
            "fixture child did not run the target test: {stdout}"
        );
        assert!(
            output.status.success(),
            "fixture child failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            fs::read_dir(&poison_git_dir).unwrap().next().is_none(),
            "fixture Git wrote into inherited GIT_DIR"
        );
        assert!(
            fs::read_dir(&poison_work_tree).unwrap().next().is_none(),
            "fixture Git wrote into inherited GIT_WORK_TREE"
        );
    }

    #[tokio::test]
    async fn listing_succeeds_when_parent_path_contains_colon() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture_at(&temp, &temp.path().join("allowed:colon"));
        commit_fixture(&repository);

        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a worktree inventory")
        };
        assert_eq!(worktrees.worktrees.len(), 1);
    }

    #[tokio::test]
    async fn listing_missing_exact_git_does_not_read_an_ancestor_repository() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let nested = repository.join("nested");
        fs::create_dir(&nested).unwrap();
        let (bin, marker) = install_git_marker(&temp);
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: nested.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;

        assert!(!marker.exists());
        assert!(matches!(response.result, Some(ListResult::Failure(_))));
    }

    #[tokio::test]
    async fn listing_empty_exact_git_does_not_read_an_ancestor_repository() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let nested = repository.join("nested");
        fs::create_dir_all(nested.join(".git")).unwrap();
        let (bin, output_path) = install_git_capture(&temp);
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: nested.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;

        let output = fs::read_to_string(output_path).unwrap();
        assert!(!output.contains(&format!("worktree {}\0", repository.display())));
        assert!(matches!(response.result, Some(ListResult::Failure(_))));
    }

    #[tokio::test]
    async fn listing_does_not_discover_a_repository_above_registered_roots() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let parent = temp.path();
        assert!(
            fixture_git()
                .args(["init", "-q", "-b", "main"])
                .arg(parent)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(parent)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid"
                ])
                .args(["commit", "--allow-empty", "-qm", "parent"])
                .status()
                .unwrap()
                .success()
        );

        let real_git = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|directory| directory.join("git"))
            .find(|candidate| candidate.is_file())
            .unwrap();
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let output = temp.path().join("git-output");
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\n/bin/rm -rf '{}'\nPATH=/usr/bin:/bin; export PATH\n'{}' \"$@\" > '{}' 2>&1\n",
                repository.join(".git").display(),
                real_git.display(),
                output.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;

        let output = fs::read_to_string(output).unwrap();
        let parent_worktree = format!("worktree {}\0", parent.display());
        assert!(
            !output.contains(&parent_worktree),
            "Git discovered the parent repository outside the registered root: {output:?}"
        );
        assert!(matches!(response.result, Some(ListResult::Failure(_))));
    }

    #[tokio::test]
    async fn empty_linked_worktree_admin_entry_marks_inventory_partial() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let linked = repository.parent().unwrap().join("linked");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&linked)
                .status()
                .unwrap()
                .success()
        );
        let admin = fs::read_dir(repository.join(".git/worktrees"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.is_dir())
            .unwrap();
        fs::write(admin.join("gitdir"), []).unwrap();

        git.listings.invalidate_all().await;
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a partial inventory")
        };
        assert!(!worktrees.complete);
        assert_eq!(worktrees.worktrees.len(), 1);
    }

    #[tokio::test]
    async fn listing_rejects_an_outside_admin_symlink_before_starting_git() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let outside = temp.path().join("outside-worktrees");
        fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, repository.join(".git/worktrees")).unwrap();
        let (bin, marker) = install_git_marker(&temp);
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;

        assert!(
            !marker.exists(),
            "Git must not start for an outside admin symlink"
        );
        assert!(matches!(response.result, Some(ListResult::Failure(_))));
    }

    #[test]
    fn admin_worktree_enumeration_is_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let common = root.join("repo/.git");
        let admin = common.join("worktrees");
        fs::create_dir_all(&admin).unwrap();
        for index in 0..=WORKTREE_ADMIN_MAX_ENTRIES {
            let entry = admin.join(format!("entry-{index}"));
            fs::create_dir(&entry).unwrap();
            fs::write(entry.join("gitdir"), "/allowed/linked/.git\n").unwrap();
        }
        let retained = open_git_directory(&common).unwrap();
        let retained_admin = open_admin_directory(&retained).unwrap().unwrap();

        assert!(
            admin_worktrees_partial_from_directory(
                &retained_admin,
                WORKTREE_ADMIN_MAX_ENTRIES + 1,
                Instant::now() + Duration::from_secs(1),
            )
            .unwrap()
        );
    }

    #[test]
    fn oversized_admin_gitdir_stops_before_reading_another_entry() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let common = root.join("repo/.git");
        let admin = common.join("worktrees");
        fs::create_dir_all(&admin).unwrap();
        for name in ["000-oversized", "999-oversized"] {
            let entry = admin.join(name);
            fs::create_dir(&entry).unwrap();
            fs::write(
                entry.join("gitdir"),
                vec![b'x'; WORKTREE_ADMIN_MAX_BYTES + 1],
            )
            .unwrap();
        }
        let retained = open_git_directory(&common).unwrap();
        let retained_admin = open_admin_directory(&retained).unwrap().unwrap();
        ADMIN_GITDIR_READS.with(|reads| reads.set(0));

        assert!(
            admin_worktrees_partial_from_directory(
                &retained_admin,
                2,
                Instant::now() + Duration::from_secs(1),
            )
            .unwrap()
        );
        assert_eq!(ADMIN_GITDIR_READS.with(std::cell::Cell::get), 1);
    }

    #[test]
    fn admin_enumeration_stays_bound_to_retained_common_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let common = root.join("common");
        let parked = root.join("parked-common");
        let replacement = root.join("replacement-common");
        let outside = temp.path().join("outside-worktrees");
        let linked = common.join("worktrees/linked");
        fs::create_dir_all(&linked).unwrap();
        fs::write(linked.join("gitdir"), "/allowed/linked/.git\n").unwrap();
        fs::create_dir_all(&outside).unwrap();
        let retained = open_git_directory(&common).unwrap();
        let retained_admin = open_admin_directory(&retained).unwrap().unwrap();
        fs::rename(&common, &parked).unwrap();
        fs::create_dir(&replacement).unwrap();
        std::os::unix::fs::symlink(&outside, replacement.join("worktrees")).unwrap();
        fs::rename(replacement, &common).unwrap();

        assert!(
            !admin_worktrees_partial_from_directory(
                &retained_admin,
                1,
                Instant::now() + Duration::from_secs(1),
            )
            .unwrap()
        );
    }

    #[test]
    fn linked_worktree_admin_target_outside_roots_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let git_dir = root.join("repo/.git/worktrees/linked");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&git_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(
            git_dir.join("gitdir"),
            format!("{}\n", outside.join(".git").display()),
        )
        .unwrap();

        assert!(resolve_linked_gitdir(&git_dir, &[root]).is_none());
    }

    #[test]
    fn replacing_a_git_directory_changes_its_filesystem_identity() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("git");
        let parked = temp.path().join("parked");
        fs::create_dir(&path).unwrap();
        let original = filesystem_identity(&path).unwrap();
        fs::rename(&path, &parked).unwrap();
        fs::create_dir(&path).unwrap();

        assert_ne!(original, filesystem_identity(&path).unwrap());
    }

    #[test]
    fn retained_git_directory_descriptor_survives_delete_and_recreate() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("git");
        fs::create_dir(&path).unwrap();
        let retained = open_git_directory(&path).unwrap();
        fs::remove_dir(&path).unwrap();
        fs::create_dir(&path).unwrap();

        assert_ne!(retained.identity, filesystem_identity(&path).unwrap());
    }

    #[test]
    fn source_revalidation_rejects_a_replaced_worktree_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let main = root.join("main");
        let source = root.join("source");
        let replacement = root.join("replacement");
        fs::create_dir_all(&root).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q", "-b", "main"])
                .arg(&main)
                .status()
                .unwrap()
                .success()
        );
        commit_fixture(&main);
        for path in [&source, &replacement] {
            assert!(
                fixture_git()
                    .args(["-C"])
                    .arg(&main)
                    .args(["worktree", "add", "--detach", "-q"])
                    .arg(path)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let guard = machine_core::RootGuard::new(&[format!("{}/**", root.display())]);
        let source = source.canonicalize().unwrap();
        let source_entry = nearest_git(&source, guard.roots()).unwrap();
        let (source_git_dir, source_common_dir) =
            checked_git_data(&source_entry, guard.roots()).unwrap();
        let pinned = pin_git_directories(&source_git_dir, &source_common_dir).unwrap();
        revalidate_listing_source(&guard, &source, &source_common_dir, &pinned).unwrap();
        fs::remove_dir_all(&source).unwrap();
        std::os::unix::fs::symlink(&replacement, &source).unwrap();

        assert_eq!(
            revalidate_listing_source(&guard, &source, &source_common_dir, &pinned,)
                .unwrap_err()
                .reason,
            GitFailureReason::EntryChanged as i32
        );
    }

    #[test]
    fn source_revalidation_rejects_replaced_git_directory_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let main = root.join("main");
        let source = root.join("source");
        let replacement = root.join("replacement");
        fs::create_dir_all(&root).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q", "-b", "main"])
                .arg(&main)
                .status()
                .unwrap()
                .success()
        );
        commit_fixture(&main);
        for path in [&source, &replacement] {
            assert!(
                fixture_git()
                    .args(["-C"])
                    .arg(&main)
                    .args(["worktree", "add", "--detach", "-q"])
                    .arg(path)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let guard = machine_core::RootGuard::new(&[format!("{}/**", root.display())]);
        let source = source.canonicalize().unwrap();
        let source_entry = nearest_git(&source, guard.roots()).unwrap();
        let (source_git_dir, source_common_dir) =
            checked_git_data(&source_entry, guard.roots()).unwrap();
        let pinned = pin_git_directories(&source_git_dir, &source_common_dir).unwrap();
        revalidate_listing_source(&guard, &source, &source_common_dir, &pinned).unwrap();
        let admins: Vec<_> = fs::read_dir(main.join(".git/worktrees"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        let source_admin = admins
            .iter()
            .find(|path| {
                fs::read_to_string(path.join("gitdir"))
                    .unwrap()
                    .contains(source.to_string_lossy().as_ref())
            })
            .unwrap();
        let replacement_admin = admins
            .iter()
            .find(|path| {
                fs::read_to_string(path.join("gitdir"))
                    .unwrap()
                    .contains(replacement.to_string_lossy().as_ref())
            })
            .unwrap();
        let parked = root.join("parked-admin");
        fs::rename(source_admin, &parked).unwrap();
        fs::rename(replacement_admin, source_admin).unwrap();

        assert_eq!(
            revalidate_listing_source(&guard, &source, &source_common_dir, &pinned)
                .unwrap_err()
                .reason,
            GitFailureReason::EntryChanged as i32
        );
    }

    #[test]
    fn source_revalidation_rejects_replaced_common_directory_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let source = root.join("source");
        let git_dir = root.join("git-dir");
        let common_dir = root.join("common");
        let replacement = root.join("common-replacement");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir(&git_dir).unwrap();
        fs::create_dir(&common_dir).unwrap();
        fs::write(
            source.join(".git"),
            format!("gitdir: {}\n", git_dir.display()),
        )
        .unwrap();
        fs::write(git_dir.join("commondir"), "../common\n").unwrap();
        let guard = machine_core::RootGuard::new(&[format!("{}/**", root.display())]);
        let source = source.canonicalize().unwrap();
        let source_entry = nearest_git(&source, guard.roots()).unwrap();
        let (source_git_dir, source_common_dir) =
            checked_git_data(&source_entry, guard.roots()).unwrap();
        let pinned = pin_git_directories(&source_git_dir, &source_common_dir).unwrap();
        revalidate_listing_source(&guard, &source, &source_common_dir, &pinned).unwrap();
        fs::create_dir(&replacement).unwrap();
        fs::remove_dir(&common_dir).unwrap();
        fs::rename(replacement, &common_dir).unwrap();

        assert_eq!(
            revalidate_listing_source(&guard, &source, &source_common_dir, &pinned)
                .unwrap_err()
                .reason,
            GitFailureReason::EntryChanged as i32
        );
    }

    #[test]
    fn source_revalidation_rejects_replaced_admin_directory_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let source = root.join("source");
        let git_dir = root.join("git-dir");
        let common_dir = root.join("common");
        let admin_dir = common_dir.join("worktrees");
        let parked = root.join("parked-worktrees");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir(&git_dir).unwrap();
        fs::create_dir_all(&admin_dir).unwrap();
        fs::write(
            source.join(".git"),
            format!("gitdir: {}\n", git_dir.display()),
        )
        .unwrap();
        fs::write(git_dir.join("commondir"), "../common\n").unwrap();
        let guard = machine_core::RootGuard::new(&[format!("{}/**", root.display())]);
        let source = source.canonicalize().unwrap();
        let source_entry = nearest_git(&source, guard.roots()).unwrap();
        let (source_git_dir, source_common_dir) =
            checked_git_data(&source_entry, guard.roots()).unwrap();
        let pinned = pin_git_directories(&source_git_dir, &source_common_dir).unwrap();
        revalidate_listing_source(&guard, &source, &source_common_dir, &pinned).unwrap();
        fs::rename(&admin_dir, &parked).unwrap();
        fs::create_dir(&admin_dir).unwrap();

        assert_eq!(
            revalidate_listing_source(&guard, &source, &source_common_dir, &pinned)
                .unwrap_err()
                .reason,
            GitFailureReason::EntryChanged as i32
        );
    }

    #[test]
    fn changed_worktree_destination_is_refused_before_switching_branches() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source_common = root.join("source/.git");
        let unrelated = root.join("unrelated");
        let destination = root.join("destination");
        fs::create_dir_all(&source_common).unwrap();
        fs::create_dir_all(unrelated.join(".git")).unwrap();
        std::os::unix::fs::symlink(&unrelated, &destination).unwrap();

        let error =
            verify_created_worktree(&destination, &source_common, std::slice::from_ref(&root))
                .unwrap_err();
        assert_eq!(error.reason(), GitFailureReason::EntryChanged);

        fs::remove_file(&destination).unwrap();
        fs::rename(&unrelated, &destination).unwrap();
        let error = verify_created_worktree(&destination, &source_common, &[root]).unwrap_err();
        assert_eq!(error.reason(), GitFailureReason::EntryChanged);
    }

    async fn assert_alternate_refused_before_git(alternate: impl FnOnce(&Path) -> Vec<u8> + Send) {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let repository = root.join("repository");
        let objects = repository.join(".git/objects");
        fs::create_dir_all(objects.join("info")).unwrap();
        fs::write(objects.join("info/alternates"), alternate(&root)).unwrap();

        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_file = config_dir.join("config.toml");
        fs::write(
            &config_file,
            format!("paths = [\"{}/**\"]\n", root.display()),
        )
        .unwrap();
        let config = machine_core::ConfigHandle::open(config_file).unwrap();
        let context = Context {
            config: Arc::new(config),
            execution_paths: Arc::new(machine_core::ExecutionPathRegistry::new()),
            state_dir: temp.path().join("state"),
            config_dir,
        };
        let git = Git {
            context,
            create_cache: IdempotencyCache::default(),
            delete_cache: IdempotencyCache::default(),
            listings: listing::ListingCoordinator::default(),
        };

        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let marker = temp.path().join("git-started");
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!("#!/bin/sh\n: > '{}'\nexit 99\n", marker.display()),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .get_repository(Request::new(GetRepositoryRequest {
                path: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;

        let Some(RepoResult::Failure(error)) = response.result else {
            panic!("expected repository refusal");
        };
        assert_eq!(error.reason, GitFailureReason::OutsideRoots as i32);
        assert!(!marker.exists(), "git shim must not start");
    }

    #[tokio::test]
    async fn crlf_object_alternate_outside_roots_is_refused_before_git() {
        assert_alternate_refused_before_git(|root| format!("{}\r\n", root.display()).into_bytes())
            .await;
    }

    #[tokio::test]
    async fn nul_truncated_object_alternate_outside_roots_is_refused_before_git() {
        assert_alternate_refused_before_git(|root| {
            let outside = root.parent().unwrap().join("outside");
            fs::create_dir_all(&outside).unwrap();
            format!("{}/../outside\0/ignored\n", root.display()).into_bytes()
        })
        .await;
    }

    #[tokio::test]
    async fn non_utf8_object_alternate_outside_roots_is_refused_before_git() {
        assert_alternate_refused_before_git(|root| {
            let outside = root
                .parent()
                .unwrap()
                .join(std::ffi::OsString::from_vec(b"outside-\xff".to_vec()));
            fs::create_dir_all(&outside).unwrap();
            let mut bytes = outside.as_os_str().as_bytes().to_vec();
            bytes.push(b'\n');
            bytes
        })
        .await;
    }

    #[test]
    fn branch_ab_parser_ignores_rename_source_named_like_header() {
        let root = Path::new("/repo");
        let data = concat!(
            "# branch.oid abc123\0",
            "# branch.head main\0",
            "# branch.upstream origin/main\0",
            "2 R. N... 100644 100644 100644 old new R100 file\0",
            "# branch.ab +4 -2\0",
        );
        let parsed = parse_status(data, 10, root, root);
        let head = parsed.head;
        let branch_ab = parsed.branch_ab;
        let branch = parsed.branch;
        assert_eq!(head.as_deref(), Some("abc123"));
        assert_eq!(branch_ab, None);
        assert_eq!(branch.as_deref(), Some("main"));
    }

    #[test]
    fn worktree_parser_normalizes_unborn_head_to_absent() {
        let parsed = parse_worktrees(
            b"worktree /repo\0HEAD 0000000000000000000000000000000000000000\0branch refs/heads/main\0\0",
        );

        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].branch.as_deref(), Some("main"));
        assert_eq!(parsed[0].head, None);

        let parsed = parse_worktrees(
            b"worktree /repo\0HEAD 0000000000000000000000000000000000000000000000000000000000000000\0branch refs/heads/main\0\0",
        );
        assert_eq!(parsed[0].head, None);
    }

    #[test]
    fn child_wait_errors_are_treated_as_timeout_cleanup() {
        let result: Result<Result<std::process::ExitStatus, ()>, tokio::time::error::Elapsed> =
            Ok(Err(()));

        assert_eq!(child_wait_outcome(&result), (true, None));
    }

    #[tokio::test]
    async fn list_worktrees_returns_timestamps_and_path_evidence() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let repository = root.join("repo");
        fs::create_dir_all(&root).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q", "-b", "main"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["config", "user.name", "Machine test"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["config", "user.email", "machine@example.invalid"])
                .status()
                .unwrap()
                .success()
        );
        fs::write(repository.join("README.md"), "initial\n").unwrap();
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["add", "README.md"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["commit", "-qm", "initial"])
                .status()
                .unwrap()
                .success()
        );
        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_file = config_dir.join("config.toml");
        fs::write(
            &config_file,
            format!("paths = [\"{}/**\"]\n", root.display()),
        )
        .unwrap();
        let config = machine_core::ConfigHandle::open(config_file).unwrap();
        let git = Git {
            context: Context {
                config: Arc::new(config),
                execution_paths: Arc::new(machine_core::ExecutionPathRegistry::new()),
                state_dir: temp.path().join("state"),
                config_dir,
            },
            create_cache: IdempotencyCache::default(),
            delete_cache: IdempotencyCache::default(),
            listings: listing::ListingCoordinator::default(),
        };

        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a worktree inventory")
        };
        assert_eq!(
            worktrees.main_root,
            repository
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .as_ref()
        );
        assert!(worktrees.complete);
        assert!(worktrees.observed_at.is_some());
        assert!(worktrees.expires_at.is_some());
        assert_eq!(worktrees.worktrees.len(), 1);
        assert_eq!(
            worktrees.worktrees[0].path_state,
            WorktreePathState::Present as i32
        );
        assert_eq!(worktrees.worktrees[0].branch.as_deref(), Some("main"));

        let linked = root.join("linked");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&linked)
                .status()
                .unwrap()
                .success()
        );
        git.listings.invalidate_all().await;
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a linked worktree inventory")
        };
        let linked = worktrees
            .worktrees
            .iter()
            .find(|worktree| worktree.path == linked.to_string_lossy())
            .unwrap();
        assert_eq!(linked.path_state, WorktreePathState::Present as i32);
        assert!(linked.head.is_some());

        let replaced_path = root.join("replaced");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&replaced_path)
                .status()
                .unwrap()
                .success()
        );
        fs::remove_dir_all(&replaced_path).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q"])
                .arg(&replaced_path)
                .status()
                .unwrap()
                .success()
        );
        git.listings.invalidate_all().await;
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a replaced-directory inventory")
        };
        assert!(!worktrees.complete);
        let replaced = worktrees
            .worktrees
            .iter()
            .find(|worktree| worktree.path == replaced_path.to_string_lossy())
            .unwrap();
        assert_eq!(replaced.path_state, WorktreePathState::Unknown as i32);
        assert_eq!(replaced.branch, None);
        assert_eq!(replaced.head, None);

        let missing = root.join("missing");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&missing)
                .status()
                .unwrap()
                .success()
        );
        fs::remove_dir_all(&missing).unwrap();
        let outside = temp.path().join("outside");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&outside)
                .status()
                .unwrap()
                .success()
        );
        git.listings.invalidate_all().await;
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a partial worktree inventory")
        };
        assert!(!worktrees.complete);
        assert!(worktrees.worktrees.iter().any(|worktree| {
            worktree.path == missing.to_string_lossy()
                && worktree.path_state == WorktreePathState::Missing as i32
        }));
        assert!(
            !worktrees
                .worktrees
                .iter()
                .any(|worktree| worktree.path == outside.to_string_lossy())
        );
    }

    #[tokio::test]
    async fn present_linked_worktree_retains_its_git_listed_path_through_a_symlink_parent() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let root = repository.parent().unwrap();
        let listed_parent = root.join("listed-parent");
        let linked = listed_parent.join("linked");
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&repository)
                .args(["worktree", "add", "--detach", "-q"])
                .arg(&linked)
                .status()
                .unwrap()
                .success()
        );
        let actual_parent = root.join("actual-parent");
        fs::rename(&listed_parent, &actual_parent).unwrap();
        std::os::unix::fs::symlink(&actual_parent, &listed_parent).unwrap();

        git.listings.invalidate_all().await;
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a linked worktree inventory")
        };
        let linked = worktrees
            .worktrees
            .iter()
            .find(|worktree| worktree.path == linked.to_string_lossy())
            .unwrap();
        assert_eq!(linked.path_state, WorktreePathState::Present as i32);
        assert_eq!(
            linked.canonical_path,
            actual_parent.join("linked").to_string_lossy()
        );
    }

    #[tokio::test]
    async fn concurrent_service_reads_start_one_git_process() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let sleep = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|directory| directory.join("sleep"))
            .find(|candidate| candidate.is_file())
            .unwrap();
        std::os::unix::fs::symlink(sleep, bin.join("sleep")).unwrap();
        let pids = temp.path().join("pids");
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$$\" >> '{}'\nsleep 3\nprintf 'worktree {}\\000HEAD 0000000000000000000000000000000000000000\\000branch refs/heads/main\\000\\000'\n",
                pids.display(),
                repository.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let first_request = Request::new(ListWorktreesRequest {
            repository: repository.to_string_lossy().into_owned(),
        });
        let second_request = Request::new(ListWorktreesRequest {
            repository: repository.to_string_lossy().into_owned(),
        });
        let first = Arc::clone(&git);
        let second = Arc::clone(&git);
        let (first, second) = tokio::join!(
            async move { first.list_worktrees(first_request).await },
            async move { second.list_worktrees(second_request).await },
        );
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        assert!(matches!(
            first.unwrap().into_inner().result,
            Some(ListResult::Worktrees(_))
        ));
        assert!(matches!(
            second.unwrap().into_inner().result,
            Some(ListResult::Worktrees(_))
        ));
        let mut started: Vec<_> = fs::read_to_string(pids)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        started.sort_unstable();
        started.dedup();
        assert_eq!(started.len(), 1, "Git process ids: {started:?}");
    }

    #[tokio::test]
    async fn blocked_metadata_times_out_without_starting_git_or_releasing_admission() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let (bin, marker) = install_git_marker(&temp);
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        git.listings
            .set_test_blocking_delay(Some(Duration::from_millis(5_500)));
        let request = Request::new(ListWorktreesRequest {
            repository: repository.to_string_lossy().into_owned(),
        });
        let task_git = Arc::clone(&git);
        let started = Instant::now();
        let first = tokio::spawn(async move { task_git.list_worktrees(request).await });
        for _ in 0..100 {
            if git.listings.test_blocking_started() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let second_git = Arc::clone(&git);
        let second_repository = repository.clone();
        let second = tokio::spawn(async move {
            second_git
                .list_worktrees(Request::new(ListWorktreesRequest {
                    repository: second_repository.to_string_lossy().into_owned(),
                }))
                .await
        });
        for _ in 0..100 {
            if git.listings.test_blocking_started_count() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let response = first.await.unwrap().unwrap().into_inner();
        let response_elapsed = started.elapsed();
        let third = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        let second = second.await.unwrap().unwrap().into_inner();
        tokio::time::sleep(Duration::from_millis(700)).await;
        let blocked_started = git.listings.test_blocking_started_count() >= 2;
        git.listings.set_test_blocking_delay(None);
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        assert!(response_elapsed < Duration::from_secs(6));
        assert!(blocked_started);
        assert!(!marker.exists());
        assert!(matches!(
            response.result,
            Some(ListResult::Failure(GitFailure {
                reason,
                ..
            })) if reason == GitFailureReason::TimedOut as i32
        ));
        assert!(matches!(
            second.result,
            Some(ListResult::Failure(GitFailure {
                reason,
                ..
            })) if reason == GitFailureReason::TimedOut as i32
        ));
        assert!(matches!(
            third.result,
            Some(ListResult::Failure(GitFailure {
                reason,
                ..
            })) if reason == GitFailureReason::Busy as i32
        ));
    }

    #[tokio::test]
    async fn missing_worktree_retains_its_listed_path_through_a_symlink_ancestor() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let root = repository.parent().unwrap();
        let target = root.join("target");
        let alias = root.join("alias");
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        let listed = alias.join("missing");
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\nprintf 'worktree {}\\000HEAD 0000000000000000000000000000000000000000\\000branch refs/heads/main\\000\\000worktree {}\\000HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\000branch refs/heads/missing\\000prunable reason\\000\\000'\n",
                repository.display(),
                listed.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a complete inventory with missing path evidence")
        };
        let missing = worktrees
            .worktrees
            .iter()
            .find(|worktree| worktree.path == listed.to_string_lossy())
            .unwrap();
        assert_eq!(
            missing.canonical_path,
            target.join("missing").to_string_lossy()
        );
        assert_eq!(missing.path_state, WorktreePathState::Missing as i32);
        assert_eq!(missing.branch.as_deref(), Some("missing"));
        assert!(worktrees.complete);
    }

    #[tokio::test]
    async fn missing_worktree_with_non_utf8_canonical_path_is_omitted() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let root = repository.parent().unwrap();
        let non_utf8_target = root.join(std::ffi::OsString::from_vec(b"target-\xff".to_vec()));
        let alias = root.join("alias");
        fs::create_dir_all(&non_utf8_target).unwrap();
        std::os::unix::fs::symlink(&non_utf8_target, &alias).unwrap();
        let listed = alias.join("missing");
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\nprintf 'worktree {}\\000HEAD 0000000000000000000000000000000000000000\\000branch refs/heads/main\\000\\000worktree {}\\000HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\000branch refs/heads/missing\\000\\000'\n",
                repository.display(),
                listed.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        let Some(ListResult::Worktrees(worktrees)) = response.result else {
            panic!("expected a partial inventory with the invalid canonical path omitted")
        };
        assert!(!worktrees.complete);
        assert_eq!(worktrees.worktrees.len(), 1);
        assert_eq!(worktrees.worktrees[0].path, repository.to_string_lossy());
    }

    #[tokio::test]
    async fn failed_create_invalidates_a_primed_inventory() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        commit_fixture(&repository);
        let initial = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(initial.result, Some(ListResult::Worktrees(_))));

        let real_git = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|directory| directory.join("git"))
            .find(|candidate| candidate.is_file())
            .unwrap();
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\ncase \"$*\" in\n  *' worktree add '*) exec '{}' \"$@\" ;;\n  *' switch --no-track --create '*) exit 1 ;;\n  *' worktree remove '*) exit 1 ;;\n  *) exec '{}' \"$@\" ;;\nesac\n",
                real_git.display(),
                real_git.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let destination = repository.parent().unwrap().join("partial");
        let response = git
            .create_worktree(Request::new(prepared_create_request(
                &git,
                "partial-create",
                &repository,
                &repository,
                &destination,
                "partial",
            )))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        assert!(matches!(response.result, Some(CreateResult::Failure(_))));
        assert!(destination.exists());

        let (guard, generation) = git.context.guard_with_generation();
        let source = guard.resolve(&repository.to_string_lossy()).unwrap();
        let read = git
            .listings
            .subscribe(
                listing::ListingKey {
                    generation,
                    source: source.canonical,
                },
                |_| {
                    Box::pin(async {
                        Ok(listing::ListingSnapshot {
                            value: Worktrees::default(),
                            expires: Instant::now() + listing::SNAPSHOT_TTL,
                        })
                    })
                },
            )
            .await
            .unwrap();
        let listing::ListingRead::Shared(subscription) = read else {
            panic!("failed mutation must invalidate the primed inventory")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await;
    }

    #[tokio::test]
    async fn cancelling_service_read_terminates_git_process() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let (git, repository) = inventory_git_fixture(&temp);
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let sleep = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|directory| directory.join("sleep"))
            .find(|candidate| candidate.is_file())
            .unwrap();
        std::os::unix::fs::symlink(sleep, bin.join("sleep")).unwrap();
        let pids = temp.path().join("pids");
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$$\" >> '{}'\nsleep 30\n",
                pids.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let request = Request::new(ListWorktreesRequest {
            repository: repository.to_string_lossy().into_owned(),
        });
        let task = tokio::spawn(async move { git.list_worktrees(request).await });
        for _ in 0..100 {
            if pids.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = fs::read_to_string(&pids)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .parse::<u32>()
            .unwrap();
        task.abort();
        let process_path = PathBuf::from(format!("/proc/{pid}"));
        for _ in 0..100 {
            if !process_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        assert!(!process_path.exists());
    }

    #[tokio::test]
    async fn list_worktrees_rejects_output_overflow_without_a_prefix() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("allowed");
        let repository = root.join("repo");
        fs::create_dir_all(&root).unwrap();
        assert!(
            fixture_git()
                .args(["init", "-q"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_file = config_dir.join("config.toml");
        fs::write(
            &config_file,
            format!("paths = [\"{}/**\"]\n", root.display()),
        )
        .unwrap();
        let config = machine_core::ConfigHandle::open(config_file).unwrap();
        let git = Git {
            context: Context {
                config: Arc::new(config),
                execution_paths: Arc::new(machine_core::ExecutionPathRegistry::new()),
                state_dir: temp.path().join("state"),
                config_dir,
            },
            create_cache: IdempotencyCache::default(),
            delete_cache: IdempotencyCache::default(),
            listings: listing::ListingCoordinator::default(),
        };
        let bin = temp.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let system_path = std::env::var_os("PATH").unwrap();
        for tool in ["head", "tr"] {
            let target = std::env::split_paths(&system_path)
                .map(|directory| directory.join(tool))
                .find(|candidate| candidate.is_file())
                .unwrap();
            std::os::unix::fs::symlink(target, bin.join(tool)).unwrap();
        }
        let shim = bin.join("git");
        fs::write(
            &shim,
            format!(
                "#!/bin/sh\nhead -c {} /dev/zero | tr '\\000' x\n",
                OUTPUT_MAX + 1
            ),
        )
        .unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
        *GIT_PATH_OVERRIDE.lock().unwrap() = Some(bin);
        let response = git
            .list_worktrees(Request::new(ListWorktreesRequest {
                repository: repository.to_string_lossy().into_owned(),
            }))
            .await
            .unwrap()
            .into_inner();
        *GIT_PATH_OVERRIDE.lock().unwrap() = None;
        let Some(ListResult::Failure(error)) = response.result else {
            panic!("expected a typed output limit failure")
        };
        assert_eq!(error.reason, GitFailureReason::OutputTooLarge as i32);
    }

    #[test]
    fn metadata_reader_rejects_fifo_without_blocking() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("metadata");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        assert!(read_regular_bytes(&path).is_err());
    }
    #[tokio::test]
    async fn create_worktree_rejects_parent_repository_outside_roots() {
        let _path_lock = PATH_LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let outside = temp.path().to_path_buf();
        let root = temp.path().join("root");
        let repository = root.join("nested");
        let target = root.join("worktree");
        fs::create_dir_all(repository.join(".git")).unwrap();
        fs::create_dir_all(&root).unwrap();
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&outside)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            fixture_git()
                .args(["-C"])
                .arg(&outside)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "initial",
                    "-q",
                ])
                .status()
                .unwrap()
                .success()
        );
        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_file = config_dir.join("config.toml");
        fs::write(
            &config_file,
            format!("paths = [\"{}/**\"]\n", root.display()),
        )
        .unwrap();
        let config = machine_core::ConfigHandle::open(config_file).unwrap();
        let git = Git {
            context: Context {
                config: Arc::new(config),
                execution_paths: Arc::new(machine_core::ExecutionPathRegistry::new()),
                state_dir: temp.path().join("state"),
                config_dir,
            },
            create_cache: IdempotencyCache::default(),
            delete_cache: IdempotencyCache::default(),
            listings: listing::ListingCoordinator::default(),
        };
        let response = git
            .create_worktree(Request::new(prepared_create_request(
                &git,
                "isolation-test",
                &repository,
                &repository,
                &target,
                "must-not-exist",
            )))
            .await
            .unwrap()
            .into_inner();
        assert!(
            matches!(response.result, Some(CreateResult::Failure(_))),
            "a nested invalid .git entry must not use the parent repository"
        );
        assert!(
            !fixture_git()
                .args(["-C"])
                .arg(&outside)
                .args([
                    "show-ref",
                    "--verify",
                    "--quiet",
                    "refs/heads/must-not-exist",
                ])
                .status()
                .unwrap()
                .success()
        );
    }
    #[tokio::test]
    async fn truncated_stderr_does_not_expose_partial_url_credentials() {
        let secret = "https://user:secret@host.invalid/";
        let mut stderr = vec![b'x'; STDERR_MAX - "https://user:secret".len()];
        stderr.extend_from_slice(secret.as_bytes());
        let (mut writer, reader) = tokio::io::duplex(stderr.len());
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt as _;
            writer.write_all(&stderr).await.unwrap();
        });
        let (stderr, truncated) = read_capped(reader, STDERR_MAX).await;
        assert!(truncated);
        let failure = process_failure(&Output {
            status: Some(1),
            stdout: Vec::new(),
            stderr,
            timed_out: false,
            bounded: true,
            stderr_bounded: truncated,
        });

        assert!(
            !failure.stderr.contains("user:"),
            "truncated stderr may end inside URL userinfo"
        );
    }
}
