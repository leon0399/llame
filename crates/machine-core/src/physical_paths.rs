#![cfg(target_os = "linux")]

//! Linux-only physical-directory evidence used by safe removal coordination.
//!
//! A [`PhysicalDirectory`] owns an open descriptor for an existing directory,
//! the statx identity observed through that descriptor, and the mount topology
//! used to map the directory to a filesystem-relative location. The path and
//! topology stay private so this evidence cannot accidentally become owner or
//! model output.

use std::{
    collections::HashSet,
    fmt,
    fs::File,
    io::Read,
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use rustix::{
    fs::{self as rustix_fs, AtFlags, FileType, Mode, OFlags, Statx, StatxFlags},
    io::Errno,
};
use thiserror::Error;

/// Maximum bytes read from `/proc/self/mountinfo`.
pub const MAX_MOUNTINFO_BYTES: usize = 1 << 20;

/// Maximum mount records accepted from one mountinfo snapshot.
pub const MAX_MOUNTINFO_ENTRIES: usize = 8_192;

const MAX_MOUNTINFO_LINE_BYTES: usize = 64 << 10;

const fn required_statx_mask() -> StatxFlags {
    StatxFlags::from_bits_retain(StatxFlags::BASIC_STATS.bits() | StatxFlags::MNT_ID.bits())
}

/// Typed refusal for missing, unsupported, malformed, or changed physical evidence.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum PhysicalPathError {
    #[error("mount topology is unavailable")]
    MountTopologyUnavailable,
    #[error("mount topology is too large")]
    MountInfoTooLarge,
    #[error("mount topology has too many entries")]
    MountInfoEntryLimit,
    #[error("mount topology is malformed")]
    MalformedMountInfo,
    #[error("mount topology is incomplete")]
    IncompleteMountInfo,
    #[error("mount topology is ambiguous")]
    AmbiguousMountInfo,
    #[error("physical path is invalid")]
    InvalidPath,
    #[error("physical directory is missing")]
    DirectoryMissing,
    #[error("physical path is not a directory")]
    NotDirectory,
    #[error("physical directory cannot be observed")]
    DirectoryUnavailable,
    #[error("physical identity is unsupported")]
    Unsupported,
    #[error("physical identity is unavailable")]
    IdentityUnavailable,
    #[error("physical directory changed")]
    DirectoryChanged,
    #[error("mount topology changed")]
    TopologyChanged,
    #[error("target is a mount point")]
    MountedTarget,
    #[error("target contains a nested mount point")]
    NestedMount,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
struct DeviceId {
    major: u32,
    minor: u32,
}

#[derive(Clone, Eq, PartialEq)]
struct MountRecord {
    id: u64,
    parent_id: u64,
    device: DeviceId,
    root: PathBuf,
    mount_point: PathBuf,
}

/// A bounded mount-namespace snapshot. Paths remain daemon-private.
#[derive(Clone, Eq, PartialEq)]
pub struct MountTopology {
    mounts: Vec<MountRecord>,
}

impl fmt::Debug for MountTopology {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MountTopology")
            .field("mount_count", &self.mounts.len())
            .finish()
    }
}

/// Result of checking a target against mount boundaries.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MountBoundary {
    /// The target is not a mount point and has no nested mount point.
    Clear,
    /// The target itself is a mount point.
    Target,
    /// A mount point exists below the target.
    Nested,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct DirectoryIdentity {
    device: DeviceId,
    inode: u64,
    mount_id: u64,
}

#[derive(Clone, Eq, PartialEq)]
struct PhysicalLocation {
    device: DeviceId,
    filesystem_relative: PathBuf,
}

/// An existing directory pinned by an open descriptor and a mount snapshot.
pub struct PhysicalDirectory {
    fd: File,
    path: PathBuf,
    identity: DirectoryIdentity,
    location: PhysicalLocation,
    topology: Arc<MountTopology>,
}

impl fmt::Debug for PhysicalDirectory {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PhysicalDirectory")
            .field(
                "device",
                &format_args!(
                    "{}:{}",
                    self.identity.device.major, self.identity.device.minor
                ),
            )
            .field("inode", &self.identity.inode)
            .field("mount_id", &self.identity.mount_id)
            .finish_non_exhaustive()
    }
}

impl MountTopology {
    /// Parses one complete, bounded Linux mountinfo table.
    pub fn parse(input: &[u8]) -> Result<Self, PhysicalPathError> {
        if input.len() > MAX_MOUNTINFO_BYTES {
            return Err(PhysicalPathError::MountInfoTooLarge);
        }
        if input.is_empty() || input.last() != Some(&b'\n') {
            return Err(PhysicalPathError::IncompleteMountInfo);
        }

        let mut mounts = Vec::new();
        let mut ids = HashSet::new();
        let mut lines = input.split(|byte| *byte == b'\n').peekable();
        while let Some(line) = lines.next() {
            if line.is_empty() {
                if lines.peek().is_some() {
                    return Err(PhysicalPathError::MalformedMountInfo);
                }
                continue;
            }
            if mounts.len() >= MAX_MOUNTINFO_ENTRIES {
                return Err(PhysicalPathError::MountInfoEntryLimit);
            }
            let record = parse_mount_record(line)?;
            if !ids.insert(record.id)
                || mounts.iter().any(|existing: &MountRecord| {
                    existing.mount_point == record.mount_point
                        && existing.parent_id == record.parent_id
                        && existing.device == record.device
                        && existing.root == record.root
                })
            {
                return Err(PhysicalPathError::AmbiguousMountInfo);
            }
            mounts.push(record);
        }

        if mounts.iter().any(|mount| {
            mount.mount_point != Path::new("/")
                && (mount.parent_id == mount.id || !ids.contains(&mount.parent_id))
        }) {
            return Err(PhysicalPathError::IncompleteMountInfo);
        }
        if !mounts
            .iter()
            .any(|mount| mount.mount_point == Path::new("/"))
        {
            return Err(PhysicalPathError::IncompleteMountInfo);
        }

        Ok(Self { mounts })
    }

    /// Reads the current process mount namespace using a bounded read.
    pub fn current() -> Result<Self, PhysicalPathError> {
        let file = File::open("/proc/self/mountinfo")
            .map_err(|_| PhysicalPathError::MountTopologyUnavailable)?;
        let mut limited = file.take((MAX_MOUNTINFO_BYTES + 1) as u64);
        let mut bytes = Vec::new();
        limited
            .read_to_end(&mut bytes)
            .map_err(|_| PhysicalPathError::MountTopologyUnavailable)?;
        Self::parse(&bytes)
    }

    /// Reports whether `path` is itself mounted or contains a nested mount.
    pub fn boundary(&self, path: &Path) -> Result<MountBoundary, PhysicalPathError> {
        let path = normalize_path(path)?;
        if self.mounts.iter().any(|mount| mount.mount_point == path) {
            return Ok(MountBoundary::Target);
        }
        if self
            .mounts
            .iter()
            .any(|mount| mount.mount_point != path && mount.mount_point.starts_with(&path))
        {
            return Ok(MountBoundary::Nested);
        }
        Ok(MountBoundary::Clear)
    }

    fn mount_for(&self, path: &Path) -> Option<&MountRecord> {
        self.mounts
            .iter()
            .enumerate()
            .filter(|(_, mount)| path.starts_with(&mount.mount_point))
            .max_by_key(|(index, mount)| (mount.mount_point.components().count(), *index))
            .map(|(_, mount)| mount)
    }

    fn location_for(
        &self,
        path: &Path,
        identity: DirectoryIdentity,
    ) -> Result<PhysicalLocation, PhysicalPathError> {
        let mount = self
            .mount_for(path)
            .ok_or(PhysicalPathError::IncompleteMountInfo)?;
        if mount.id != identity.mount_id {
            return Err(PhysicalPathError::IdentityUnavailable);
        }
        if mount.device != identity.device {
            return Err(PhysicalPathError::IdentityUnavailable);
        }
        if !mount.root.is_absolute() {
            return Err(PhysicalPathError::IdentityUnavailable);
        }
        let suffix = path
            .strip_prefix(&mount.mount_point)
            .map_err(|_| PhysicalPathError::IdentityUnavailable)?;
        let filesystem_relative = if suffix.as_os_str().is_empty() {
            mount.root.clone()
        } else {
            mount.root.join(suffix)
        };
        Ok(PhysicalLocation {
            device: mount.device,
            filesystem_relative,
        })
    }
}

impl PhysicalDirectory {
    /// Opens and observes an existing directory with the current topology.
    pub fn observe(path: &Path) -> Result<Self, PhysicalPathError> {
        let topology = Arc::new(MountTopology::current()?);
        Self::observe_against(path, topology)
    }

    /// Opens and observes an existing directory against a shared topology snapshot.
    pub fn observe_against(
        path: &Path,
        topology: Arc<MountTopology>,
    ) -> Result<Self, PhysicalPathError> {
        let path = normalize_path(path)?;
        let (fd, identity) = open_directory(&path)?;
        let location = topology.location_for(&path, identity)?;
        Ok(Self {
            fd,
            path,
            identity,
            location,
            topology,
        })
    }

    /// Validates this descriptor, path, and topology against a supplied snapshot.
    pub fn validate_against(&self, topology: &MountTopology) -> Result<(), PhysicalPathError> {
        if topology != self.topology.as_ref() {
            return Err(PhysicalPathError::TopologyChanged);
        }
        self.validate_identity(topology)
    }

    /// Re-reads mountinfo and validates the retained descriptor and path.
    pub fn validate_current(&self) -> Result<(), PhysicalPathError> {
        let topology = MountTopology::current()?;
        self.validate_against(&topology)
    }

    /// Returns physical overlap after validating both observations against one
    /// current topology snapshot.
    pub fn overlaps(&self, other: &Self) -> Result<bool, PhysicalPathError> {
        let topology = MountTopology::current()?;
        self.overlaps_against(other, &topology)
    }

    /// Returns physical overlap after validating both observations against a supplied snapshot.
    pub fn overlaps_against(
        &self,
        other: &Self,
        topology: &MountTopology,
    ) -> Result<bool, PhysicalPathError> {
        self.validate_against(topology)?;
        other.validate_against(topology)?;
        Ok(physical_locations_overlap(&self.location, &other.location))
    }

    /// Returns the current mount-boundary state after validating this observation.
    pub fn mount_boundary(&self) -> Result<MountBoundary, PhysicalPathError> {
        let topology = MountTopology::current()?;
        self.mount_boundary_against(&topology)
    }

    /// Returns the mount-boundary state after validation against a supplied snapshot.
    pub fn mount_boundary_against(
        &self,
        topology: &MountTopology,
    ) -> Result<MountBoundary, PhysicalPathError> {
        self.validate_against(topology)?;
        topology.boundary(&self.path)
    }

    /// Refuses a target mount point or nested mount after current validation.
    pub fn ensure_unmounted(&self) -> Result<(), PhysicalPathError> {
        let topology = MountTopology::current()?;
        self.ensure_unmounted_against(&topology)
    }

    /// Refuses a target mount point or nested mount after supplied-snapshot validation.
    pub fn ensure_unmounted_against(
        &self,
        topology: &MountTopology,
    ) -> Result<(), PhysicalPathError> {
        match self.mount_boundary_against(topology)? {
            MountBoundary::Clear => Ok(()),
            MountBoundary::Target => Err(PhysicalPathError::MountedTarget),
            MountBoundary::Nested => Err(PhysicalPathError::NestedMount),
        }
    }

    fn validate_identity(&self, topology: &MountTopology) -> Result<(), PhysicalPathError> {
        let pinned = stat_directory(&self.fd)?;
        if pinned != self.identity {
            return Err(PhysicalPathError::DirectoryChanged);
        }
        let (current_fd, current) = open_directory(&self.path)?;
        if current != self.identity {
            return Err(PhysicalPathError::DirectoryChanged);
        }
        let location = topology.location_for(&self.path, current)?;
        if location != self.location {
            return Err(PhysicalPathError::DirectoryChanged);
        }
        drop(current_fd);
        Ok(())
    }
}

/// Reads and parses the current process mount namespace.
pub fn current_mount_topology() -> Result<MountTopology, PhysicalPathError> {
    MountTopology::current()
}

/// Opens and observes an existing directory.
pub fn observe_directory(path: &Path) -> Result<PhysicalDirectory, PhysicalPathError> {
    PhysicalDirectory::observe(path)
}

fn parse_mount_record(line: &[u8]) -> Result<MountRecord, PhysicalPathError> {
    if line.len() > MAX_MOUNTINFO_LINE_BYTES
        || line.first() == Some(&b' ')
        || line.last() == Some(&b' ')
        || line.windows(2).any(|window| window == b"  ")
        || line.iter().any(|byte| matches!(byte, b'\t' | b'\r' | 0))
    {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    let fields: Vec<&[u8]> = line.split(|byte| *byte == b' ').collect();
    let separators = fields
        .iter()
        .enumerate()
        .filter_map(|(index, field)| (*field == b"-").then_some(index))
        .collect::<Vec<_>>();
    if separators.len() != 1 {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    let separator = separators[0];
    if separator < 6 || fields.len() != separator + 4 {
        return Err(PhysicalPathError::MalformedMountInfo);
    }

    let id = parse_decimal(fields[0]).ok_or(PhysicalPathError::MalformedMountInfo)?;
    let parent_id = parse_decimal(fields[1]).ok_or(PhysicalPathError::MalformedMountInfo)?;
    let device = parse_device(fields[2]).ok_or(PhysicalPathError::MalformedMountInfo)?;
    let root = decode_mount_root(fields[3])?;
    let mount_point = decode_mount_point(fields[4])?;
    if id == 0 {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    Ok(MountRecord {
        id,
        parent_id,
        device,
        root,
        mount_point,
    })
}

fn parse_decimal(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || bytes.iter().any(|byte| !byte.is_ascii_digit()) {
        return None;
    }
    bytes.iter().try_fold(0_u64, |value, byte| {
        value
            .checked_mul(10)
            .and_then(|value| value.checked_add(u64::from(byte - b'0')))
    })
}

fn parse_device(bytes: &[u8]) -> Option<DeviceId> {
    let separator = bytes.iter().position(|byte| *byte == b':')?;
    let (major, minor) = bytes.split_at(separator);
    let minor = minor.get(1..)?;
    Some(DeviceId {
        major: parse_decimal(major)?.try_into().ok()?,
        minor: parse_decimal(minor)?.try_into().ok()?,
    })
}

fn decode_mount_root(bytes: &[u8]) -> Result<PathBuf, PhysicalPathError> {
    let path = PathBuf::from(std::ffi::OsString::from_vec(decode_escaped(bytes)?));
    if path.is_absolute() && !is_normalized_absolute(&path) {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    Ok(path)
}

fn decode_mount_point(bytes: &[u8]) -> Result<PathBuf, PhysicalPathError> {
    let path = PathBuf::from(std::ffi::OsString::from_vec(decode_escaped(bytes)?));
    if !is_normalized_absolute(&path) {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    Ok(path)
}

fn decode_escaped(bytes: &[u8]) -> Result<Vec<u8>, PhysicalPathError> {
    if bytes.is_empty() {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut cursor = 0;
    while cursor < bytes.len() {
        if bytes[cursor] != b'\\' {
            decoded.push(bytes[cursor]);
            cursor += 1;
            continue;
        }
        if cursor + 3 >= bytes.len()
            || !bytes[cursor + 1..cursor + 4]
                .iter()
                .all(|byte| (b'0'..=b'7').contains(byte))
        {
            return Err(PhysicalPathError::MalformedMountInfo);
        }
        let value =
            (bytes[cursor + 1] - b'0') * 64 + (bytes[cursor + 2] - b'0') * 8 + bytes[cursor + 3]
                - b'0';
        if !matches!(value, 9 | 10 | 32 | 92) {
            return Err(PhysicalPathError::MalformedMountInfo);
        }
        decoded.push(value);
        cursor += 4;
    }
    if decoded.contains(&0) {
        return Err(PhysicalPathError::MalformedMountInfo);
    }
    Ok(decoded)
}

fn normalize_path(path: &Path) -> Result<PathBuf, PhysicalPathError> {
    if !path.is_absolute() || path.as_os_str().as_bytes().contains(&0) {
        return Err(PhysicalPathError::InvalidPath);
    }
    let mut normalized = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::CurDir | Component::ParentDir => {
                return Err(PhysicalPathError::InvalidPath);
            }
            Component::Prefix(_) => return Err(PhysicalPathError::InvalidPath),
        }
    }
    Ok(normalized)
}

fn is_normalized_absolute(path: &Path) -> bool {
    path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::RootDir | Component::Normal(_)))
}

fn open_directory(path: &Path) -> Result<(File, DirectoryIdentity), PhysicalPathError> {
    let fd = rustix_fs::open(
        path,
        OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(map_open_error)?;
    let file = File::from(fd);
    let identity = stat_directory(&file)?;
    Ok((file, identity))
}

fn stat_directory(file: &File) -> Result<DirectoryIdentity, PhysicalPathError> {
    let required = required_statx_mask();
    let stat = rustix_fs::statx(file, "", AtFlags::EMPTY_PATH, required).map_err(map_stat_error)?;
    if !StatxFlags::from_bits_retain(stat.stx_mask).contains(required) {
        return Err(PhysicalPathError::Unsupported);
    }
    if FileType::from_raw_mode(u32::from(stat.stx_mode)) != FileType::Directory {
        return Err(PhysicalPathError::NotDirectory);
    }
    if stat.stx_ino == 0 || stat.stx_mnt_id == 0 {
        return Err(PhysicalPathError::IdentityUnavailable);
    }
    Ok(identity_from_stat(&stat))
}

const fn identity_from_stat(stat: &Statx) -> DirectoryIdentity {
    DirectoryIdentity {
        device: DeviceId {
            major: stat.stx_dev_major,
            minor: stat.stx_dev_minor,
        },
        inode: stat.stx_ino,
        mount_id: stat.stx_mnt_id,
    }
}

const fn map_open_error(error: Errno) -> PhysicalPathError {
    match error {
        Errno::NOENT => PhysicalPathError::DirectoryMissing,
        Errno::NOTDIR | Errno::LOOP => PhysicalPathError::NotDirectory,
        Errno::NOSYS | Errno::OPNOTSUPP => PhysicalPathError::Unsupported,
        _ => PhysicalPathError::DirectoryUnavailable,
    }
}

const fn map_stat_error(error: Errno) -> PhysicalPathError {
    match error {
        Errno::NOSYS | Errno::OPNOTSUPP => PhysicalPathError::Unsupported,
        _ => PhysicalPathError::IdentityUnavailable,
    }
}

fn physical_locations_overlap(left: &PhysicalLocation, right: &PhysicalLocation) -> bool {
    left.device == right.device
        && (left.filesystem_relative == right.filesystem_relative
            || left
                .filesystem_relative
                .starts_with(&right.filesystem_relative)
            || right
                .filesystem_relative
                .starts_with(&left.filesystem_relative))
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        os::unix::ffi::OsStrExt,
        path::{Path, PathBuf},
    };

    use super::*;

    fn mount_line(
        id: u64,
        parent_id: u64,
        root: &str,
        mount_point: &str,
        optional: &str,
    ) -> String {
        format!("{id} {parent_id} 8:1 {root} {mount_point} rw{optional} - ext4 /dev/test rw\n")
    }

    fn fixture_topology() -> Result<MountTopology, PhysicalPathError> {
        let input = format!(
            "{}{}{}{}",
            mount_line(1, 0, "/", "/", ""),
            mount_line(2, 1, "/source", "/alias", " shared:1"),
            mount_line(3, 1, "/app/sub", "/descendant", " master:1"),
            mount_line(4, 1, "/", "/application", ""),
        );
        MountTopology::parse(input.as_bytes())
    }

    fn location(device: (u32, u32), filesystem_relative: &str) -> PhysicalLocation {
        PhysicalLocation {
            device: DeviceId {
                major: device.0,
                minor: device.1,
            },
            filesystem_relative: PathBuf::from(filesystem_relative),
        }
    }

    #[test]
    fn parses_escaped_mount_paths_and_optional_fields() -> Result<(), PhysicalPathError> {
        let input = format!(
            "{}{}",
            mount_line(1, 0, "/", "/", ""),
            mount_line(
                2,
                1,
                "/source\\040dir",
                "/alias\\011dir\\134part",
                " shared:1 master:1",
            ),
        );
        let topology = MountTopology::parse(input.as_bytes())?;
        let alias = topology
            .mounts
            .iter()
            .find(|mount| mount.id == 2)
            .ok_or(PhysicalPathError::MalformedMountInfo)?;
        assert_eq!(alias.root.as_os_str().as_bytes(), b"/source dir");
        assert_eq!(
            alias.mount_point.as_os_str().as_bytes(),
            b"/alias\tdir\\part"
        );
        Ok(())
    }

    #[test]
    fn rejects_malformed_oversize_and_incomplete_mount_tables() {
        assert_eq!(
            MountTopology::parse(b"").err(),
            Some(PhysicalPathError::IncompleteMountInfo)
        );
        assert_eq!(
            MountTopology::parse(b"1 0 8:1 / / rw - ext4 source rw").err(),
            Some(PhysicalPathError::IncompleteMountInfo)
        );
        assert_eq!(
            MountTopology::parse(
                b"1 0 8:1 / / rw - ext4 source rw\n2 0 8:1 / / rw - ext4 source rw\n"
            )
            .err(),
            Some(PhysicalPathError::AmbiguousMountInfo)
        );
        assert_eq!(
            MountTopology::parse(
                b"1 0 8:1 / / rw - ext4 source rw\n2 1 8:1 /bad\\999 /alias rw - ext4 source rw\n"
            )
            .err(),
            Some(PhysicalPathError::MalformedMountInfo)
        );
        let oversized = vec![b'x'; MAX_MOUNTINFO_BYTES + 1];
        assert_eq!(
            MountTopology::parse(&oversized).err(),
            Some(PhysicalPathError::MountInfoTooLarge)
        );
    }

    #[test]
    fn rejects_entry_overflow_and_missing_root() {
        let mut too_many = String::new();
        for id in 1..=(MAX_MOUNTINFO_ENTRIES as u64 + 1) {
            too_many.push_str(&mount_line(id, 1, "/", &format!("/m{id}"), ""));
        }
        assert_eq!(
            MountTopology::parse(too_many.as_bytes()).err(),
            Some(PhysicalPathError::MountInfoEntryLimit)
        );
        let no_root = mount_line(1, 0, "/", "/only", "");
        assert_eq!(
            MountTopology::parse(no_root.as_bytes()).err(),
            Some(PhysicalPathError::IncompleteMountInfo)
        );
        let missing_parent = format!(
            "{}{}",
            mount_line(1, 0, "/", "/", ""),
            mount_line(2, 99, "/", "/child", "")
        );
        assert_eq!(
            MountTopology::parse(missing_parent.as_bytes()).err(),
            Some(PhysicalPathError::IncompleteMountInfo)
        );
    }

    #[test]
    fn accepts_namespace_root_self_parent() {
        let root = mount_line(1, 1, "/", "/", "");
        assert!(MountTopology::parse(root.as_bytes()).is_ok());
    }

    #[test]
    fn accepts_namespace_root_with_missing_parent() {
        let root = mount_line(1, 99, "/", "/", "");
        assert!(MountTopology::parse(root.as_bytes()).is_ok());
    }

    #[test]
    fn rejects_non_root_with_missing_parent() {
        let input = format!(
            "{}{}",
            mount_line(1, 1, "/", "/", ""),
            mount_line(2, 99, "/", "/child", "")
        );
        assert_eq!(
            MountTopology::parse(input.as_bytes()).err(),
            Some(PhysicalPathError::IncompleteMountInfo)
        );
    }

    #[test]
    fn physical_overlap_is_symmetric_and_segment_aware() {
        let ancestor = location((8, 1), "/app");
        let descendant = location((8, 1), "/app/subtree");
        let sibling = location((8, 1), "/application");
        let unrelated = location((8, 1), "/other");
        assert!(physical_locations_overlap(&ancestor, &descendant));
        assert!(physical_locations_overlap(&descendant, &ancestor));
        assert!(!physical_locations_overlap(&ancestor, &sibling));
        assert!(!physical_locations_overlap(&ancestor, &unrelated));
    }

    #[test]
    fn bind_aliases_with_different_mount_ids_map_to_one_location() -> Result<(), PhysicalPathError>
    {
        let topology = fixture_topology()?;
        let source = Path::new("/source/file");
        let alias = Path::new("/alias/file");
        let source_identity = DirectoryIdentity {
            device: DeviceId { major: 8, minor: 1 },
            inode: 10,
            mount_id: 1,
        };
        let alias_identity = DirectoryIdentity {
            device: DeviceId { major: 8, minor: 1 },
            inode: 11,
            mount_id: 2,
        };
        let source_location = topology.location_for(source, source_identity)?;
        let alias_location = topology.location_for(alias, alias_identity)?;
        assert!(physical_locations_overlap(
            &source_location,
            &alias_location
        ));
        Ok(())
    }

    #[test]
    fn descendant_only_bind_alias_overlaps_its_physical_ancestor() -> Result<(), PhysicalPathError>
    {
        let topology = fixture_topology()?;
        let ordinary = topology.location_for(
            Path::new("/app"),
            DirectoryIdentity {
                device: DeviceId { major: 8, minor: 1 },
                inode: 10,
                mount_id: 1,
            },
        )?;
        let alias = topology.location_for(
            Path::new("/descendant"),
            DirectoryIdentity {
                device: DeviceId { major: 8, minor: 1 },
                inode: 11,
                mount_id: 3,
            },
        )?;
        assert!(physical_locations_overlap(&ordinary, &alias));
        Ok(())
    }

    #[test]
    fn mount_boundary_detects_target_nested_and_clear_paths() -> Result<(), PhysicalPathError> {
        let input = format!(
            "{}{}{}{}{}",
            mount_line(1, 0, "/", "/", ""),
            mount_line(2, 1, "/", "/target", ""),
            mount_line(3, 2, "/", "/target/cache", ""),
            mount_line(4, 2, "/", "/target/work/cache", ""),
            mount_line(5, 1, "/", "/application", ""),
        );
        let topology = MountTopology::parse(input.as_bytes())?;
        assert_eq!(
            topology.boundary(Path::new("/target"))?,
            MountBoundary::Target
        );
        assert_eq!(
            topology.boundary(Path::new("/target/work"))?,
            MountBoundary::Nested
        );
        assert_eq!(
            topology.boundary(Path::new("/target/"))?,
            MountBoundary::Target
        );
        assert_eq!(
            topology.boundary(Path::new("/application"))?,
            MountBoundary::Target
        );
        assert_eq!(topology.boundary(Path::new("/app"))?, MountBoundary::Clear);
        assert_eq!(topology.boundary(Path::new("/"))?, MountBoundary::Target);
        Ok(())
    }

    #[test]
    fn observes_and_revalidates_an_existing_directory() -> Result<(), PhysicalPathError> {
        let temporary = tempfile::tempdir().map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let target = temporary.path().join("target");
        fs::create_dir(&target).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let observation = PhysicalDirectory::observe(&target)?;
        observation.validate_current()?;
        assert_eq!(observation.mount_boundary()?, MountBoundary::Clear);
        Ok(())
    }

    #[test]
    fn retained_descriptor_rejects_replaced_directory() -> Result<(), PhysicalPathError> {
        let temporary = tempfile::tempdir().map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let target = temporary.path().join("target");
        let moved = temporary.path().join("moved");
        fs::create_dir(&target).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let observation = PhysicalDirectory::observe(&target)?;
        fs::rename(&target, &moved).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        fs::create_dir(&target).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        assert_eq!(
            observation.validate_current().err(),
            Some(PhysicalPathError::DirectoryChanged)
        );
        assert_eq!(stat_directory(&observation.fd)?, observation.identity);
        Ok(())
    }

    #[test]
    fn changed_topology_invalidates_an_observation() -> Result<(), PhysicalPathError> {
        let temporary = tempfile::tempdir().map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let target = temporary.path().join("target");
        fs::create_dir(&target).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let observation = PhysicalDirectory::observe(&target)?;
        let mut changed = (*observation.topology).clone();
        changed.mounts.push(MountRecord {
            id: u64::MAX,
            parent_id: 1,
            device: DeviceId { major: 8, minor: 1 },
            root: PathBuf::from("/synthetic"),
            mount_point: PathBuf::from("/synthetic"),
        });
        assert_eq!(
            observation.validate_against(&changed).err(),
            Some(PhysicalPathError::TopologyChanged)
        );
        Ok(())
    }

    #[test]
    fn debug_and_errors_do_not_include_host_paths() -> Result<(), PhysicalPathError> {
        let temporary = tempfile::tempdir().map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let target = temporary.path().join("private");
        fs::create_dir(&target).map_err(|_| PhysicalPathError::DirectoryUnavailable)?;
        let observation = PhysicalDirectory::observe(&target)?;
        let debug = format!("{observation:?}");
        assert!(!debug.contains(temporary.path().to_string_lossy().as_ref()));
        assert_eq!(
            PhysicalPathError::DirectoryChanged.to_string(),
            "physical directory changed"
        );
        Ok(())
    }
}
