//! Address enforcement: a path is served only when a registered directory root
//! or an exact entry admits it, and where it resolves is admitted too. Paths
//! bound addressing; they are not a Sandbox.

use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

use tonic::Status;

use crate::{paths::PathEntry, refusal};

/// How many symbolic-link hops one resolution follows before refusing.
const MAX_LINK_DEPTH: u32 = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    File,
    Directory,
    Other,
    Missing,
}

/// A path that passed address enforcement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardedPath {
    /// The path as submitted, lexically normalised.
    pub path: PathBuf,
    /// Where it resolves; it may not exist yet.
    pub canonical: PathBuf,
    pub kind: PathKind,
    pub size: Option<u64>,
    pub is_link: bool,
    /// Whether the caller requested file admission, including exact entries.
    pub file_operation: bool,
}

#[derive(Clone, Debug)]
pub struct RootGuard {
    /// Recursive entries: the directories a tree operation may address.
    roots: Vec<PathBuf>,
    /// Exact entries: files a file operation may address.
    exact: Vec<PathBuf>,
}

/// `path` with `.` and `..` folded lexically. `..` above `/` stays at `/`.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::ParentDir => {
                out.pop();
            }
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
        }
    }
    out
}

/// Whether `target` is one of `roots` or lies below one.
pub fn is_inside(roots: &[PathBuf], target: &Path) -> bool {
    roots.iter().any(|root| target.starts_with(root))
}

fn is_absent(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
        || error.raw_os_error() == Some(rustix::io::Errno::NOTDIR.raw_os_error())
}

/// The canonical location of `target`, which need not exist: the deepest
/// existing ancestor resolves as a whole and the missing suffix is appended;
/// a link at or above the missing part is followed by its own text.
fn canonical_target(target: &Path, depth: u32) -> Result<PathBuf, Status> {
    if depth > MAX_LINK_DEPTH {
        return Err(refusal::path_not_registered());
    }
    match fs::canonicalize(target) {
        Ok(path) => return Ok(path),
        Err(error) if is_absent(&error) => {}
        Err(_) => return Err(refusal::path_not_registered()),
    }
    let Some(parent) = target.parent() else {
        return Ok(target.to_path_buf());
    };
    let Some(name) = target.file_name() else {
        return Err(refusal::path_not_registered());
    };
    let is_link = fs::symlink_metadata(target).is_ok_and(|meta| meta.file_type().is_symlink());
    if is_link {
        let hop = fs::read_link(target).map_err(|_| refusal::path_not_registered())?;
        let next = if hop.is_absolute() {
            hop
        } else {
            canonical_target(parent, depth)?.join(hop)
        };
        return canonical_target(&next, depth + 1);
    }
    Ok(canonical_target(parent, depth)?.join(name))
}

impl RootGuard {
    pub fn new(paths: &[String]) -> Self {
        let entries: Vec<PathEntry> = paths
            .iter()
            .filter_map(|path| PathEntry::parse(path))
            .collect();
        Self::from_entries(&entries)
    }

    pub fn from_entries(entries: &[PathEntry]) -> Self {
        Self {
            roots: entries
                .iter()
                .filter(|entry| entry.recursive)
                .map(|entry| entry.path.clone())
                .collect(),
            exact: entries
                .iter()
                .filter(|entry| !entry.recursive)
                .map(|entry| entry.path.clone())
                .collect(),
        }
    }

    /// The directory roots: the only entries a tree operation may address.
    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// The guarded form of `path` for a tree operation, or the fixed refusal.
    /// Exact entries do not admit a directory list, recursive search, Workspace,
    /// command working directory, or git operation.
    pub fn resolve(&self, path: &str) -> Result<GuardedPath, Status> {
        self.resolve_against(path, false)
    }

    /// The guarded form of `path` for a file operation: stat, read, edit, and
    /// write, which an exact entry may also admit.
    pub fn resolve_file(&self, path: &str) -> Result<GuardedPath, Status> {
        self.resolve_against(path, true)
    }

    fn resolve_against(&self, path: &str, exact: bool) -> Result<GuardedPath, Status> {
        if !path.starts_with('/') || path.contains('\0') {
            return Err(refusal::invalid_argument(
                "A Machine path must be an absolute POSIX path.",
            ));
        }
        let lexical = normalize(Path::new(path));
        if !self.admits(&lexical, exact) {
            return Err(refusal::path_not_registered());
        }
        if (path.ends_with('/')
            || path
                .split('/')
                .any(|component| component == "." || component == ".."))
            && fs::metadata(path).is_err_and(|error| {
                error.raw_os_error() == Some(rustix::io::Errno::NOTDIR.raw_os_error())
                    || (path.ends_with('/') && error.kind() == io::ErrorKind::NotFound)
            })
        {
            return Err(refusal::path_not_registered());
        }
        let canonical = canonical_target(&lexical, 0)?;
        if !self.admits(&canonical, exact) {
            return Err(refusal::path_not_registered());
        }
        let is_link =
            fs::symlink_metadata(&lexical).is_ok_and(|meta| meta.file_type().is_symlink());
        let (kind, size) = match fs::metadata(&lexical) {
            Ok(meta) if meta.is_file() => (PathKind::File, Some(meta.len())),
            Ok(meta) if meta.is_dir() => (PathKind::Directory, Some(meta.len())),
            Ok(meta) => (PathKind::Other, Some(meta.len())),
            Err(_) => (PathKind::Missing, None),
        };
        Ok(GuardedPath {
            path: lexical,
            canonical,
            kind,
            size,
            is_link,
            file_operation: exact,
        })
    }

    /// Whether this scope admits `target`: a directory root always, an exact
    /// entry only for a file operation and only at that exact path.
    fn admits(&self, target: &Path, exact: bool) -> bool {
        is_inside(&self.roots, target) || (exact && self.exact.iter().any(|entry| entry == target))
    }

    /// Refuses when `path` no longer passes the admission it passed before.
    pub fn verify_unchanged(&self, before: &GuardedPath) -> Result<(), Status> {
        let path = before.path.to_string_lossy();
        let after = if before.file_operation {
            self.resolve_file(&path)?
        } else {
            self.resolve(&path)?
        };
        if after.canonical == before.canonical {
            Ok(())
        } else {
            Err(refusal::path_not_registered())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    fn guard(root: &Path) -> RootGuard {
        RootGuard::new(&[format!(
            "{}/**",
            root.canonicalize().unwrap().to_string_lossy()
        )])
    }

    fn denied(result: Result<GuardedPath, Status>) -> bool {
        result.is_err_and(|status| status.code() == tonic::Code::PermissionDenied)
    }

    #[test]
    fn serves_inside_and_refuses_outside() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("a.txt"), "x").unwrap();
        let guard = guard(&root);
        let ok = guard
            .resolve(&root.join("a.txt").to_string_lossy())
            .unwrap();
        assert_eq!(ok.kind, PathKind::File);
        assert!(denied(guard.resolve("/etc/passwd")));
        assert!(denied(guard.resolve(&format!("{}/../x", root.display()))));
    }

    #[test]
    fn refuses_a_sibling_with_the_root_as_text_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        fs::create_dir(base.join("app")).unwrap();
        fs::create_dir(base.join("application")).unwrap();
        let guard = guard(&base.join("app"));
        assert!(denied(
            guard.resolve(&base.join("application/x").to_string_lossy())
        ));
    }

    #[test]
    fn refuses_links_out_including_dangling_ones() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("root");
        fs::create_dir(&root).unwrap();
        fs::write(base.join("secret"), "s").unwrap();
        symlink(base.join("secret"), root.join("out")).unwrap();
        symlink(base.join("missing/deeper"), root.join("dangling")).unwrap();
        symlink(root.join("inner.txt"), root.join("in")).unwrap();
        let guard = guard(&root);
        assert!(denied(guard.resolve(&root.join("out").to_string_lossy())));
        assert!(denied(
            guard.resolve(&root.join("dangling").to_string_lossy())
        ));
        assert!(denied(
            guard.resolve(&root.join("dangling/new.txt").to_string_lossy())
        ));
        let inner = guard.resolve(&root.join("in").to_string_lossy()).unwrap();
        assert_eq!(inner.kind, PathKind::Missing);
        assert!(inner.is_link);
    }
    #[test]
    fn resolves_parent_components_after_following_links() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir_all(outside.join("dir")).unwrap();
        symlink(outside.join("dir"), root.join("sub/link")).unwrap();
        symlink("sub/link/../x", root.join("relative")).unwrap();
        symlink(root.join("sub/link/../x"), root.join("absolute")).unwrap();
        let guard = guard(&root);

        assert!(denied(
            guard.resolve(&root.join("relative").to_string_lossy())
        ));
        assert!(denied(
            guard.resolve(&root.join("absolute").to_string_lossy())
        ));
    }

    #[test]
    fn refuses_file_paths_spelled_as_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join(".env");
        fs::write(&file, "secret").unwrap();
        let guard = guard(&root);

        for path in [
            format!("{}/.", file.display()),
            format!("{}/..", file.display()),
            format!("{}/", file.display()),
        ] {
            assert!(denied(guard.resolve(&path)));
        }
        assert!(guard.resolve(&format!("{}/", root.display())).is_ok());
    }

    #[test]
    fn refuses_relative_paths() {
        let guard = RootGuard::new(&["/".into()]);
        assert!(
            guard
                .resolve("relative")
                .is_err_and(|s| s.code() == tonic::Code::InvalidArgument)
        );
    }

    #[test]
    fn rechecks_keep_operation_mode_when_recursive_admission_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("notes.md").to_string_lossy().into_owned();
        fs::write(&file, "notes").unwrap();
        let original = RootGuard::new(&[format!("{}/**", root.display()), file.clone()]);
        let file_operation = original.resolve_file(&file).unwrap();
        let tree_operation = original.resolve(&file).unwrap();
        let exact_only = RootGuard::new(&[file]);
        assert!(exact_only.verify_unchanged(&file_operation).is_ok());
        assert!(exact_only.verify_unchanged(&tree_operation).is_err());
        assert!(
            RootGuard::new(&[])
                .verify_unchanged(&file_operation)
                .is_err()
        );
    }

    #[test]
    fn exact_entries_admit_only_their_own_file() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let notes = base.join("notes.md");
        fs::write(&notes, "n").unwrap();
        let guard = RootGuard::new(&[notes.to_string_lossy().into_owned()]);

        let admitted = guard.resolve_file(&notes.to_string_lossy()).unwrap();
        assert_eq!(admitted.kind, PathKind::File);
        assert!(admitted.file_operation);
        assert!(denied(
            guard.resolve_file(&base.join("sibling.md").to_string_lossy())
        ));
        assert!(denied(
            guard.resolve_file(&base.join("notes.md/child").to_string_lossy())
        ));
        // A tree operation never sees an exact entry.
        assert!(denied(guard.resolve(&base.to_string_lossy())));
        assert!(denied(guard.resolve(&notes.to_string_lossy())));
    }

    #[test]
    fn exact_entries_admit_a_missing_file_and_do_not_list_a_directory() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let missing = base.join("created.md");
        let directory = base.join("tree");
        fs::create_dir(&directory).unwrap();
        let guard = RootGuard::new(&[
            missing.to_string_lossy().into_owned(),
            directory.to_string_lossy().into_owned(),
        ]);

        assert_eq!(
            guard.resolve_file(&missing.to_string_lossy()).unwrap().kind,
            PathKind::Missing
        );
        assert!(denied(guard.resolve(&directory.to_string_lossy())));
    }

    #[test]
    fn a_link_does_not_extend_exact_scope() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let target = base.join("target.md");
        let link = base.join("link.md");
        fs::write(&target, "t").unwrap();
        symlink(&target, &link).unwrap();
        let unregistered = RootGuard::new(&[link.to_string_lossy().into_owned()]);
        assert!(denied(unregistered.resolve_file(&link.to_string_lossy())));

        let both = RootGuard::new(&[
            link.to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
        ]);
        let admitted = both.resolve_file(&link.to_string_lossy()).unwrap();
        assert!(admitted.is_link);
        assert!(admitted.file_operation);
        assert_eq!(admitted.canonical, target.canonicalize().unwrap());
    }
}
