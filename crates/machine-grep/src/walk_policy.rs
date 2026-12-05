//! The walk policy: what a tree enumeration of the daemon does not enter.

use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};

use rustix::{
    fd::OwnedFd,
    fs as unix_fs,
    fs::{AtFlags, FileType, Mode, OFlags},
};

/// Leaf names an enumeration never enters or opens, at any depth.
pub const FIXED_SET: [&str; 5] = [".git", ".jj", ".hg", ".svn", "node_modules"];

/// Ignore matchers, each anchored at the directory that holds its file.
pub type IgnoreRules = Vec<(PathBuf, ignore::gitignore::Gitignore)>;

/// Whether the fixed set names this entry's leaf.
pub fn is_fixed(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| FIXED_SET.iter().any(|fixed| name == *fixed))
}

/// The deepest registered root that holds `path`, or `path` itself.
pub fn registered_root<'a>(roots: &'a [PathBuf], path: &'a Path) -> &'a Path {
    roots
        .iter()
        .filter(|registered| path.starts_with(registered))
        .max_by_key(|registered| registered.components().count())
        .map_or(path, PathBuf::as_path)
}

pub fn collect_ignores(root: &Path, registered_root: &Path, rules: &mut IgnoreRules) {
    for (dir, git) in ignore_ancestors(root, registered_root, |dir| dir.join(".git").exists()) {
        if git {
            add_ignore_file(&dir, ".gitignore", rules);
        }
        add_ignore_file(&dir, ".ignore", rules);
    }
}

fn ignore_ancestors(
    root: &Path,
    registered_root: &Path,
    is_repository: impl Fn(&Path) -> bool,
) -> Vec<(PathBuf, bool)> {
    let mut ancestors = Vec::new();
    let mut dir = root.to_path_buf();
    while dir.starts_with(registered_root) {
        ancestors.push(dir.clone());
        if dir == registered_root {
            break;
        }
        if !dir.pop() {
            break;
        }
    }
    let ordered = ancestors.into_iter().rev().collect::<Vec<_>>();
    let repository = ordered
        .iter()
        .rposition(|dir| is_repository(dir))
        .unwrap_or(0);
    ordered
        .into_iter()
        .enumerate()
        .map(|(index, dir)| (dir, index >= repository))
        .collect()
}

pub(crate) fn collect_open_ignores(
    root: &Path,
    registered: &Path,
    open: impl Fn(&Path) -> rustix::io::Result<OwnedFd>,
) -> std::io::Result<IgnoreRules> {
    let mut rules = Vec::new();
    let ancestors = ignore_ancestors(root, registered, |dir| {
        open(dir).is_ok_and(|fd| unix_fs::statat(fd, ".git", AtFlags::SYMLINK_NOFOLLOW).is_ok())
    });
    for (path, git) in ancestors {
        let fd = open(&path)?;
        if git {
            add_open_ignore_file(&path, &fd, ".gitignore", &mut rules)?;
        }
        add_open_ignore_file(&path, &fd, ".ignore", &mut rules)?;
    }
    Ok(rules)
}

pub(crate) fn add_open_ignore_files(
    path: &Path,
    fd: &OwnedFd,
    rules: &mut IgnoreRules,
) -> std::io::Result<()> {
    add_open_ignore_file(path, fd, ".gitignore", rules)?;
    add_open_ignore_file(path, fd, ".ignore", rules)
}

fn add_open_ignore_file(
    dir: &Path,
    parent: &OwnedFd,
    name: &str,
    rules: &mut IgnoreRules,
) -> std::io::Result<()> {
    use rustix::io::Errno;
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let fd = match unix_fs::openat(parent, name, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT | Errno::LOOP) => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if FileType::from_raw_mode(unix_fs::fstat(&fd)?.st_mode) != FileType::RegularFile {
        return Ok(());
    }
    let mut builder = ignore::gitignore::GitignoreBuilder::new(dir);
    let source = dir.join(name);
    let mut reader = BufReader::new(fs::File::from(fd)).take(1024 * 1024 + 1);
    let mut line = Vec::new();
    let mut first = true;
    loop {
        line.clear();
        let size = reader.read_until(b'\n', &mut line)?;
        if reader.limit() == 0 {
            return Err(std::io::Error::other(
                "Ignore file exceeds the traversal limit.",
            ));
        }
        if size == 0 {
            break;
        }
        let line = std::str::from_utf8(&line).map_err(std::io::Error::other)?;
        let line = line
            .strip_suffix('\n')
            .map_or(line, |line| line.strip_suffix('\r').unwrap_or(line));
        let line = if std::mem::take(&mut first) {
            line.trim_start_matches('\u{feff}')
        } else {
            line
        };
        builder
            .add_line(Some(source.clone()), line)
            .map_err(std::io::Error::other)?;
    }
    let matcher = builder.build().map_err(std::io::Error::other)?;
    rules.push((dir.to_path_buf(), matcher));
    Ok(())
}

pub fn add_ignore_files(dir: &Path, rules: &mut IgnoreRules) {
    add_ignore_file(dir, ".gitignore", rules);
    add_ignore_file(dir, ".ignore", rules);
}

fn add_ignore_file(dir: &Path, name: &str, rules: &mut IgnoreRules) {
    let file = dir.join(name);
    let Ok(metadata) = fs::symlink_metadata(&file) else {
        return;
    };
    if !metadata.is_file() {
        return;
    }
    let mut builder = ignore::gitignore::GitignoreBuilder::new(dir);
    if builder.add(&file).is_none()
        && let Ok(matcher) = builder.build()
    {
        rules.push((dir.to_path_buf(), matcher));
    }
}

pub fn ignored(
    path: &Path,
    is_dir: bool,
    rules: &[(PathBuf, ignore::gitignore::Gitignore)],
) -> bool {
    let mut ignored = false;
    for (dir, matcher) in rules {
        if !path.starts_with(dir) {
            continue;
        }
        let matched = matcher.matched(path, is_dir);
        if matched.is_ignore() {
            ignored = true;
        } else if matched.is_whitelist() {
            ignored = false;
        }
    }
    ignored
}

pub fn is_ignore_file(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|name| matches!(name, ".gitignore" | ".ignore"))
}
