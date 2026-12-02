//! Delete the selected entry without resolving symlinks, then its exact Git registration.
use std::{
    ffi::{OsStr, OsString},
    fs,
    os::fd::AsRawFd,
    path::{Component, Path, PathBuf},
    time::Instant,
};

use machine_core::{Context, RootGuard, guard};
use machine_protocol::v1::{GitFailure, GitFailureReason};
use rustix::fs::{Mode, open, openat};
use tonic::Status;

use super::{
    GitDirectoryHandle, WORKTREE_ADMIN_MAX_BYTES, WORKTREE_ADMIN_MAX_ENTRIES,
    admin_directory_flags, checked_git_data, failure, git_directory_handle, invalid, nearest_git,
    open_admin_directory, read_admin_gitdir, run_os, succeed,
};

pub fn target(guard: &RootGuard, value: &str) -> Result<PathBuf, Status> {
    if !value.starts_with('/') || value.contains('\0') {
        return Err(machine_core::refusal::invalid_argument(
            "An absolute path is required.",
        ));
    }
    let path = guard::normalize(Path::new(value));
    if path.file_name().is_none() || !guard::is_inside(guard.roots(), &path) {
        return Err(machine_core::refusal::path_not_registered());
    }
    Ok(path)
}

fn descriptor_path(directory: &fs::File) -> PathBuf {
    PathBuf::from(format!(
        "/proc/{}/fd/{}",
        std::process::id(),
        directory.as_raw_fd()
    ))
}

// Open every ancestor separately. A concurrent rename cannot redirect a held
// directory descriptor, and O_NOFOLLOW rejects symlinks at every component.
fn open_directory(path: &Path) -> Result<fs::File, GitFailure> {
    let mut directory = open("/", admin_directory_flags(), Mode::empty())
        .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
    for component in path.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                directory = openat(&directory, name, admin_directory_flags(), Mode::empty())
                    .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?;
            }
            Component::Prefix(_) | Component::CurDir | Component::ParentDir => {
                return Err(invalid(
                    "The removal path must not contain relative components.",
                ));
            }
        }
    }
    Ok(fs::File::from(directory))
}

fn registration(
    common: &Path,
    admin: &GitDirectoryHandle,
    target: &Path,
    deadline: Instant,
) -> Result<OsString, GitFailure> {
    let entries = fs::read_dir(descriptor_path(&admin.file))
        .map_err(|_| failure(GitFailureReason::GitFailed, ""))?;
    let mut found = None;
    let mut remaining = WORKTREE_ADMIN_MAX_BYTES;
    for (count, entry) in entries.enumerate() {
        if count >= WORKTREE_ADMIN_MAX_ENTRIES || Instant::now() >= deadline {
            return Err(failure(GitFailureReason::TimedOut, ""));
        }
        let entry = entry.map_err(|_| failure(GitFailureReason::GitFailed, ""))?;
        let name = entry.file_name();
        let Some(value) = read_admin_gitdir(&admin.file, &name, remaining) else {
            continue;
        };
        remaining = remaining.saturating_sub(value.len());
        let Ok(value) = std::str::from_utf8(&value) else {
            continue;
        };
        let pointer = Path::new(value.trim());
        let pointer = if pointer.is_absolute() {
            pointer.to_path_buf()
        } else {
            common.join("worktrees").join(&name).join(pointer)
        };
        if guard::normalize(&pointer) == target.join(".git") {
            if found.is_some() {
                return Err(failure(GitFailureReason::EntryChanged, ""));
            }
            found = Some(name);
        }
    }
    found.ok_or_else(|| {
        failure(
            GitFailureReason::NotARepository,
            "The selected worktree registration was not found.",
        )
    })
}

fn remove_entry(directory: &fs::File, name: &OsStr, link_only: bool) -> Result<(), GitFailure> {
    // Rust's Unix remove_dir_all uses descriptor-relative, no-follow removal.
    // The only ancestor link here is the trusted kernel reference to our FD.
    let path = descriptor_path(directory).join(name);
    let removed = if link_only {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    };
    match removed {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(failure(
            GitFailureReason::GitFailed,
            "The worktree entry could not be removed.",
        )),
    }
}

async fn check_clean(
    context: &Context,
    parent: &fs::File,
    leaf: &OsStr,
    common: &Path,
    deadline: Instant,
) -> Result<(), GitFailure> {
    let (_, target_common) = checked_git_data(
        &descriptor_path(parent).join(leaf).join(".git"),
        context.guard().roots(),
    )?;
    if target_common != common {
        return Err(failure(GitFailureReason::EntryChanged, ""));
    }
    let directory = fs::File::from(
        openat(parent, leaf, admin_directory_flags(), Mode::empty())
            .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?,
    );
    let args = [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
    ]
    .map(OsString::from);
    let output = run_os(&descriptor_path(&directory), &args, deadline).await;
    if !succeed(&output) {
        return Err(failure(
            GitFailureReason::GitFailed,
            "The worktree state could not be read.",
        ));
    }
    if !output.stdout.is_empty() {
        return Err(failure(
            GitFailureReason::GitFailed,
            "The worktree is not clean.",
        ));
    }
    let submodules = run_os(
        &descriptor_path(&directory),
        &["submodule", "status"].map(OsString::from),
        deadline,
    )
    .await;
    if !succeed(&submodules) {
        return Err(failure(
            GitFailureReason::GitFailed,
            "The submodule state could not be read.",
        ));
    }
    // '-' marks an uninitialized entry; initialized modules can hold local history.
    if submodules
        .stdout
        .split(|byte| *byte == b'\n')
        .any(|line| line.first().is_some_and(|byte| *byte != b'-'))
    {
        return Err(failure(
            GitFailureReason::GitFailed,
            "Initialized submodules require explicit force removal.",
        ));
    }
    Ok(())
}

pub async fn remove(
    context: Context,
    repository: PathBuf,
    target: PathBuf,
    force: bool,
    deadline: Instant,
) -> Result<(), GitFailure> {
    let roots = context.guard().roots().to_vec();
    let entry = nearest_git(&repository, &roots)
        .ok_or_else(|| failure(GitFailureReason::NotARepository, ""))?;
    let (_, common) = checked_git_data(&entry, &roots)?;
    if repository.starts_with(&target) || common.starts_with(&target) || target.starts_with(&common)
    {
        return Err(invalid(
            "The removal target overlaps the parent repository or its Git metadata.",
        ));
    }
    let common_handle = git_directory_handle(open_directory(&common)?)?;
    let admin = open_admin_directory(&common_handle)?
        .ok_or_else(|| failure(GitFailureReason::NotARepository, ""))?;
    let name = registration(&common, &admin, &target, deadline)?;
    let record = fs::File::from(
        openat(&admin.file, &name, admin_directory_flags(), Mode::empty())
            .map_err(|_| failure(GitFailureReason::EntryChanged, ""))?,
    );
    match fs::symlink_metadata(descriptor_path(&record).join("locked")) {
        Ok(_) => {
            return Err(failure(
                GitFailureReason::GitFailed,
                "The worktree is locked.",
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(failure(GitFailureReason::EntryChanged, "")),
    }
    let parent = open_directory(
        target
            .parent()
            .ok_or_else(|| invalid("A worktree parent is required."))?,
    )?;
    let leaf = target
        .file_name()
        .ok_or_else(|| invalid("A worktree name is required."))?
        .to_os_string();
    let path = descriptor_path(&parent).join(&leaf);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(failure(GitFailureReason::EntryChanged, "")),
    };
    if !force && metadata.is_none() {
        return Err(failure(
            GitFailureReason::GitFailed,
            "The worktree state could not be read.",
        ));
    }
    let link_only = metadata
        .as_ref()
        .is_some_and(|metadata| metadata.file_type().is_symlink());
    if !force && !link_only {
        check_clean(&context, &parent, &leaf, &common, deadline).await?;
    }
    tokio::task::spawn_blocking(move || {
        remove_entry(&parent, &leaf, link_only)?;
        remove_entry(&admin.file, &name, false)
    })
    .await
    .map_err(|_| failure(GitFailureReason::GitFailed, "Worktree removal failed."))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_parent_cannot_redirect_removal_after_a_symlink_swap()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let selected = temp.path().join("selected");
        let moved = temp.path().join("moved");
        let source = temp.path().join("source");
        fs::create_dir_all(selected.join("child"))?;
        fs::create_dir_all(source.join("child"))?;
        fs::write(source.join("child/kept"), "source")?;
        let parent = open_directory(&selected).map_err(|_| "parent could not be pinned")?;
        fs::rename(&selected, &moved)?;
        std::os::unix::fs::symlink(&source, &selected)?;
        remove_entry(&parent, OsStr::new("child"), false).map_err(|_| "entry removal failed")?;
        assert!(!moved.join("child").exists());
        assert_eq!(fs::read_to_string(source.join("child/kept"))?, "source");
        assert!(fs::symlink_metadata(&selected)?.file_type().is_symlink());
        Ok(())
    }
}
