#![cfg(target_os = "linux")]
#![expect(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "The disposable mount fixture uses assertions for infrastructure failures"
)]

use std::{
    env,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
};

use machine_core::{
    ExecutionPathError, ExecutionPathRegistry, RootGuard,
    physical_paths::{MountBoundary, PhysicalPath},
};

const FIXTURE_OPT_IN: &str = "LLAME_MOUNT_PROOF_CI";
const FIXTURE_SENTINEL: &str = "/mount-fixture-sentinel";
const FIXTURE_SENTINEL_CONTENT: &str = "llame-physical-mount-fixture-v1\n";

#[test]
#[ignore = "requires the disposable Docker mount namespace from worktree-mounts.yml"]
fn physical_paths_map_actual_bind_aliases_and_volume_boundaries() {
    require_disposable_mount_fixture();
    make_mount_namespace_private();
    AliasFixture::new().assert_physical_proofs();
}

struct AliasFixture {
    source: PathBuf,
    source_subtree: PathBuf,
    exact_alias: PathBuf,
    descendant_alias: PathBuf,
    same_disk_other: PathBuf,
    separate_volume: PathBuf,
    _exact_mount: MountGuard,
    _descendant_mount: MountGuard,
    _volume_mount: MountGuard,
}

impl AliasFixture {
    fn new() -> Self {
        let root = fixture_root();
        let source = root.join("source");
        let source_subtree = source.join("subtree");
        let exact_alias = root.join("exact-alias");
        let descendant_alias = root.join("descendant-alias");
        let same_disk_other = root.join("same-disk-other");
        let separate_volume = root.join("separate-volume");
        fs::create_dir_all(&source_subtree).expect("create bind source subtree");
        fs::create_dir(&exact_alias).expect("create exact bind target");
        fs::create_dir(&descendant_alias).expect("create descendant bind target");
        fs::create_dir(&same_disk_other).expect("create unrelated same-disk directory");
        fs::create_dir(&separate_volume).expect("create separate-volume mount target");
        fs::write(source.join("README.md"), b"bind source\n").expect("write bind source file");
        let exact_mount = bind_mount(&source, &exact_alias);
        let descendant_mount = bind_mount(&source_subtree, &descendant_alias);
        let volume_mount = tmpfs_mount(&separate_volume);
        fs::write(separate_volume.join("volume-marker"), b"tmpfs\n").expect("write tmpfs marker");
        Self {
            source,
            source_subtree,
            exact_alias,
            descendant_alias,
            same_disk_other,
            separate_volume,
            _exact_mount: exact_mount,
            _descendant_mount: descendant_mount,
            _volume_mount: volume_mount,
        }
    }

    fn assert_physical_proofs(&self) {
        let source_observation = PhysicalPath::observe(&self.source).expect("observe bind source");
        let source_subtree_observation =
            PhysicalPath::observe(&self.source_subtree).expect("observe bind source subtree");
        let exact_alias_observation =
            PhysicalPath::observe(&self.exact_alias).expect("observe exact bind alias");
        let descendant_alias_observation =
            PhysicalPath::observe(&self.descendant_alias).expect("observe descendant bind alias");
        let same_disk_observation = PhysicalPath::observe(&self.same_disk_other)
            .expect("observe unrelated same-disk directory");
        let separate_volume_observation =
            PhysicalPath::observe(&self.separate_volume).expect("observe separate volume");

        assert_eq!(
            exact_alias_observation.mount_boundary().unwrap(),
            MountBoundary::Target
        );
        assert_eq!(
            descendant_alias_observation.mount_boundary().unwrap(),
            MountBoundary::Target
        );
        self.assert_device_relationships();
        assert!(
            source_observation
                .overlaps(&exact_alias_observation)
                .unwrap()
        );
        assert!(
            source_observation
                .overlaps(&descendant_alias_observation)
                .unwrap()
        );
        assert!(
            source_subtree_observation
                .overlaps(&descendant_alias_observation)
                .unwrap()
        );
        assert!(
            exact_alias_observation
                .overlaps(&descendant_alias_observation)
                .unwrap()
        );
        assert!(!source_observation.overlaps(&same_disk_observation).unwrap());
        assert!(
            !source_observation
                .overlaps(&separate_volume_observation)
                .unwrap()
        );
    }

    fn assert_device_relationships(&self) {
        assert_eq!(
            fs::metadata(&self.source).unwrap().dev(),
            fs::metadata(&self.exact_alias).unwrap().dev()
        );
        assert_eq!(
            fs::metadata(&self.source_subtree).unwrap().dev(),
            fs::metadata(&self.descendant_alias).unwrap().dev()
        );
        assert_eq!(
            fs::metadata(&self.source).unwrap().dev(),
            fs::metadata(&self.same_disk_other).unwrap().dev()
        );
        assert_ne!(
            fs::metadata(&self.source).unwrap().dev(),
            fs::metadata(&self.separate_volume).unwrap().dev()
        );
    }
}

#[test]
#[ignore = "requires the disposable Docker mount namespace from worktree-mounts.yml"]
fn mounted_roots_and_nested_mounts_refuse_removal_before_effects() {
    require_disposable_mount_fixture();
    make_mount_namespace_private();

    let mut fixture = GitFixture::new();
    let guard = fixture.guard();
    let registry = ExecutionPathRegistry::new();
    fixture.assert_mounted_root_refusal(&registry, &guard);
    fixture.assert_nested_mount_refusal(&registry, &guard);
}

impl GitFixture {
    fn assert_mounted_root_refusal(&mut self, registry: &ExecutionPathRegistry, guard: &RootGuard) {
        let mounted_root_source = self.root.join("mounted-root-source");
        fs::create_dir(&mounted_root_source).expect("create mounted-root source");
        fs::write(mounted_root_source.join("README.md"), b"replacement\n")
            .expect("write mounted-root replacement");
        let mounted_root = bind_mount(&mounted_root_source, &self.main);

        for (force, operation_id) in [
            (false, "mounted-root-removal-without-force"),
            (true, "mounted-root-removal-with-force"),
        ] {
            assert_eq!(
                registry
                    .prepare_removal(operation_id, guard, self.main.to_str().unwrap(), force,)
                    .unwrap_err(),
                ExecutionPathError::MountedTarget
            );
            self.assert_retained_descriptors_unchanged();
        }
        drop(mounted_root);
        self.assert_unchanged();
        prove_removal_can_be_prepared_after_refusal(
            registry,
            guard,
            &self.main,
            "mounted-root-removal-without-force",
            false,
        );
        prove_removal_can_be_prepared_after_refusal(
            registry,
            guard,
            &self.main,
            "mounted-root-removal-with-force",
            true,
        );
        self.assert_unchanged();
    }

    fn assert_nested_mount_refusal(&mut self, registry: &ExecutionPathRegistry, guard: &RootGuard) {
        let nested_source = self.root.join("nested-bind-source");
        let ignored_nested_target = self.linked.join("cache");
        fs::create_dir(&nested_source).expect("create nested bind source");
        fs::create_dir(&ignored_nested_target).expect("create ignored nested target");
        fs::write(nested_source.join("marker"), b"nested replacement\n")
            .expect("write nested bind replacement");
        self.git(&self.linked.clone(), &["check-ignore", "--quiet", "cache"]);
        let nested_mount = bind_mount(&nested_source, &ignored_nested_target);

        for (force, operation_id) in [
            (false, "nested-removal-without-force"),
            (true, "nested-removal-with-force"),
        ] {
            assert_eq!(
                registry
                    .prepare_removal(operation_id, guard, self.linked.to_str().unwrap(), force,)
                    .unwrap_err(),
                ExecutionPathError::NestedMount
            );
            self.assert_retained_descriptors_unchanged();
        }
        drop(nested_mount);
        self.assert_unchanged();
        prove_removal_can_be_prepared_after_refusal(
            registry,
            guard,
            &self.linked,
            "nested-removal-without-force",
            false,
        );
        prove_removal_can_be_prepared_after_refusal(
            registry,
            guard,
            &self.linked,
            "nested-removal-with-force",
            true,
        );
        self.assert_unchanged();
    }
}

#[test]
#[ignore = "requires the disposable Docker mount namespace from worktree-mounts.yml"]
fn active_directory_uses_refuse_both_force_modes_without_effects() {
    require_disposable_mount_fixture();
    make_mount_namespace_private();

    let mut fixture = GitFixture::new();
    let guard = fixture.guard();
    let registry = ExecutionPathRegistry::new();
    let use_ack = registry
        .register_use(
            "active-directory-use",
            &guard,
            fixture.linked.to_str().unwrap(),
        )
        .expect("register active directory use");

    for (force, operation_id) in [
        (false, "active-use-removal-without-force"),
        (true, "active-use-removal-with-force"),
    ] {
        assert_eq!(
            registry
                .prepare_removal(
                    operation_id,
                    &guard,
                    fixture.linked.to_str().unwrap(),
                    force,
                )
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );
        fixture.assert_unchanged();
    }

    registry
        .release_use(use_ack)
        .expect("release active directory use");
    prove_removal_can_be_prepared_after_refusal(
        &registry,
        &guard,
        &fixture.linked,
        "active-use-removal-without-force",
        false,
    );
    prove_removal_can_be_prepared_after_refusal(
        &registry,
        &guard,
        &fixture.linked,
        "active-use-removal-with-force",
        true,
    );
    fixture.assert_unchanged();
}

fn require_disposable_mount_fixture() {
    assert!(
        matches!(env::var(FIXTURE_OPT_IN).as_deref(), Ok("1")),
        "mount proof tests require {FIXTURE_OPT_IN}=1"
    );
    assert!(
        Path::new("/.dockerenv").is_file(),
        "mount proof tests require the disposable Docker fixture"
    );
    assert_eq!(
        fs::read_to_string(FIXTURE_SENTINEL).expect("read image sentinel"),
        FIXTURE_SENTINEL_CONTENT
    );
    assert_eq!(
        std::process::id(),
        1,
        "the test binary must be the container's direct PID 1"
    );
}

fn make_mount_namespace_private() {
    let status = Command::new("mount")
        .args(["--make-rprivate", "/"])
        .status()
        .expect("run mount --make-rprivate");
    assert!(status.success(), "make-rprivate failed with {status}");
}

fn fixture_root() -> PathBuf {
    tempfile::tempdir_in("/fixtures")
        .expect("create namespace-lifetime fixture directory")
        .keep()
}

fn bind_mount(source: &Path, target: &Path) -> MountGuard {
    let status = Command::new("mount")
        .args(["--bind"])
        .arg(source)
        .arg(target)
        .status()
        .expect("run bind mount");
    assert!(
        status.success(),
        "bind mount {} -> {} failed with {status}",
        source.display(),
        target.display()
    );
    MountGuard {
        target: target.to_owned(),
    }
}

fn tmpfs_mount(target: &Path) -> MountGuard {
    let status = Command::new("mount")
        .args(["-t", "tmpfs", "-o", "size=16m", "tmpfs"])
        .arg(target)
        .status()
        .expect("run tmpfs mount");
    assert!(
        status.success(),
        "tmpfs mount at {} failed with {status}",
        target.display()
    );
    MountGuard {
        target: target.to_owned(),
    }
}

fn prove_removal_can_be_prepared_after_refusal(
    registry: &ExecutionPathRegistry,
    guard: &RootGuard,
    target: &Path,
    operation_id: &str,
    force: bool,
) {
    let ack = registry
        .prepare_removal(operation_id, guard, target.to_str().unwrap(), force)
        .expect("refused removal must not leave a registry entry");
    registry
        .release_removal(ack)
        .expect("release post-refusal removal reservation");
}

struct MountGuard {
    target: PathBuf,
}

impl Drop for MountGuard {
    fn drop(&mut self) {
        let _ = Command::new("umount").arg("--").arg(&self.target).status();
    }
}

struct RetainedFile {
    path: PathBuf,
    file: File,
    bytes: Vec<u8>,
    device: u64,
    inode: u64,
}

impl RetainedFile {
    fn open(path: PathBuf) -> Self {
        let file = File::open(&path).expect("open retained fixture file");
        let metadata = file.metadata().expect("stat retained fixture file");
        Self {
            bytes: fs::read(&path).expect("read retained fixture file"),
            device: metadata.dev(),
            inode: metadata.ino(),
            path,
            file,
        }
    }

    fn assert_descriptor_unchanged(&mut self) {
        self.file
            .seek(SeekFrom::Start(0))
            .expect("rewind retained fixture descriptor");
        let mut bytes = Vec::new();
        self.file
            .read_to_end(&mut bytes)
            .expect("read retained fixture descriptor");
        assert_eq!(bytes, self.bytes, "retained file bytes changed");
        let metadata = self
            .file
            .metadata()
            .expect("stat retained fixture descriptor");
        assert_eq!(metadata.dev(), self.device, "retained file device changed");
        assert_eq!(metadata.ino(), self.inode, "retained file inode changed");
    }

    fn assert_path_unchanged(&self) {
        assert_eq!(
            fs::read(&self.path).expect("read fixture file after refusal"),
            self.bytes,
            "fixture file changed after refusal"
        );
        let metadata = fs::metadata(&self.path).expect("stat fixture file after refusal");
        assert_eq!(metadata.dev(), self.device, "fixture file device changed");
        assert_eq!(metadata.ino(), self.inode, "fixture file inode changed");
    }
}

struct GitFixture {
    root: PathBuf,
    home: PathBuf,
    main: PathBuf,
    linked: PathBuf,
    retained_files: Vec<RetainedFile>,
    worktree_list: String,
}

impl GitFixture {
    fn new() -> Self {
        let root = fixture_root();
        let home = root.join("home");
        let main = root.join("main");
        let linked = root.join("linked");
        fs::create_dir(&home).expect("create fixture HOME");
        fs::create_dir(&main).expect("create main repository");

        let mut fixture = Self {
            root,
            home,
            main,
            linked,
            retained_files: Vec::new(),
            worktree_list: String::new(),
        };
        fixture.git(&fixture.main.clone(), &["init", "--initial-branch=main"]);
        fixture.git(
            &fixture.main.clone(),
            &["config", "user.name", "mount-proof"],
        );
        fixture.git(
            &fixture.main.clone(),
            &["config", "user.email", "mount-proof@example.invalid"],
        );
        fs::write(fixture.main.join("README.md"), b"repository README\n")
            .expect("write repository README");
        fs::write(fixture.main.join(".gitignore"), b"cache/\n")
            .expect("write repository ignore file");
        fixture.git(&fixture.main.clone(), &["add", "README.md", ".gitignore"]);
        fixture.git(&fixture.main.clone(), &["commit", "-m", "initial"]);
        let linked_path = fixture.linked.to_string_lossy().into_owned();
        fixture.git(
            &fixture.main.clone(),
            &["worktree", "add", "--detach", linked_path.as_str(), "HEAD"],
        );

        let admin_root = fixture.main.join(".git/worktrees");
        let mut admin_directories = fs::read_dir(&admin_root)
            .expect("read worktree administration directory")
            .map(|entry| entry.expect("read worktree administration entry").path())
            .filter(|path| path.is_dir())
            .collect::<Vec<_>>();
        admin_directories.sort();
        assert_eq!(admin_directories.len(), 1, "expected one linked worktree");
        let admin_directory = admin_directories.pop().unwrap();
        let mut admin_files = fs::read_dir(admin_directory)
            .expect("read worktree administration files")
            .map(|entry| entry.expect("read worktree administration file").path())
            .filter(|path| path.is_file())
            .collect::<Vec<_>>();
        admin_files.sort();

        fixture
            .retained_files
            .push(RetainedFile::open(fixture.main.join("README.md")));
        fixture
            .retained_files
            .push(RetainedFile::open(fixture.linked.join("README.md")));
        fixture
            .retained_files
            .extend(admin_files.into_iter().map(RetainedFile::open));
        fixture.worktree_list =
            fixture.git(&fixture.main.clone(), &["worktree", "list", "--porcelain"]);
        fixture
    }

    fn guard(&self) -> RootGuard {
        RootGuard::new(&[format!("{}/**", self.root.display())])
    }

    fn git(&self, directory: &Path, arguments: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(directory)
            .env("HOME", &self.home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(arguments)
            .output()
            .expect("run fixture git command");
        assert!(
            output.status.success(),
            "git {:?} failed with {}: {}",
            arguments,
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn assert_retained_descriptors_unchanged(&mut self) {
        for retained_file in &mut self.retained_files {
            retained_file.assert_descriptor_unchanged();
        }
    }

    fn assert_unchanged(&mut self) {
        self.assert_retained_descriptors_unchanged();
        for retained_file in &self.retained_files {
            retained_file.assert_path_unchanged();
        }
        assert_eq!(
            self.git(&self.main.clone(), &["worktree", "list", "--porcelain"]),
            self.worktree_list,
            "Git worktree registration changed"
        );
    }
}
