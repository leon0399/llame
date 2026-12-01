#![cfg(target_os = "linux")]

use std::{
    collections::HashMap,
    fmt,
    path::Path,
    sync::{Arc, Mutex, MutexGuard, TryLockError},
};

use thiserror::Error;
use uuid::Uuid;

use crate::{
    GuardedPath, PathKind, RootGuard,
    physical_paths::{MountTopology, PhysicalPath, PhysicalPathError},
};

const DEFAULT_CAPACITY: usize = 256;
const MAX_IDENTIFIER_BYTES: usize = 256;

/// A private daemon epoch and evidence identifier returned to trusted callers.
/// Neither field identifies a path or a physical object.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub struct ExecutionPathAck {
    epoch: Uuid,
    evidence_id: Uuid,
}

/// A daemon-private startup proof for a process relay.
///
/// This binds the declared path to the directory observed before the child
/// starts and never becomes an owner-visible value.
pub struct ExecutionPathPathProof {
    guarded: GuardedPath,
    physical: PhysicalPath,
}

impl ExecutionPathPathProof {
    pub fn canonical(&self) -> &Path {
        &self.guarded.canonical
    }

    pub fn verify(&self, guard: &RootGuard, requested: &str) -> Result<(), ExecutionPathError> {
        let requested = guard
            .resolve(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        if requested.canonical != self.guarded.canonical {
            return Err(ExecutionPathError::PathAdmissionChanged);
        }
        guard
            .verify_unchanged(&requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        guard
            .verify_unchanged(&self.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        let topology = current_topology()?;
        self.physical
            .validate_against(&topology)
            .map_err(map_physical)
    }
}

impl ExecutionPathAck {
    /// Reconstructs a trusted acknowledgement persisted by the API.
    pub const fn from_parts(epoch: Uuid, evidence_id: Uuid) -> Self {
        Self { epoch, evidence_id }
    }

    pub const fn epoch(self) -> Uuid {
        self.epoch
    }

    pub const fn evidence_id(self) -> Uuid {
        self.evidence_id
    }
}

impl fmt::Debug for ExecutionPathAck {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ExecutionPathAck")
            .field("epoch", &self.epoch)
            .field("evidence_id", &self.evidence_id)
            .finish()
    }
}

/// Inputs required to authorize one removal mutation.
pub struct RemovalVerificationRequest<'a> {
    pub operation_id: &'a str,
    pub ack: ExecutionPathAck,
    pub guard: &'a RootGuard,
    pub path: &'a str,
    pub force: bool,
}

/// Fixed refusal reasons for execution-path coordination.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ExecutionPathError {
    #[error("execution path registry is busy")]
    Busy,
    #[error("execution path registry is full")]
    Capacity,
    #[error("execution path identifier is invalid")]
    InvalidIdentifier,
    #[error("execution path identifier is already bound to another path or force choice")]
    IdentifierConflict,
    #[error("execution path acknowledgement belongs to another daemon epoch")]
    StaleEpoch,
    #[error("execution path use was not found")]
    UseNotFound,
    #[error("execution path removal was not found")]
    RemovalNotFound,
    #[error("execution path overlaps an active use")]
    UseConflict,
    #[error("execution path overlaps an active removal")]
    RemovalConflict,
    #[error("execution path removal already started")]
    RemovalStarted,
    #[error("execution path request does not match its acknowledgement")]
    RequestMismatch,
    #[error("path admission changed")]
    PathAdmissionChanged,
    #[error("physical directory is missing")]
    DirectoryMissing,
    #[error("physical path is not a directory")]
    NotDirectory,
    #[error("physical path changed")]
    PhysicalPathChanged,
    #[error("mount topology changed")]
    TopologyChanged,
    #[error("physical evidence is unavailable")]
    PhysicalEvidenceUnavailable,
    #[error("target is a mount point")]
    MountedTarget,
    #[error("target contains a nested mount point")]
    NestedMount,
}

#[derive(Debug)]
struct UseEntry {
    ack: ExecutionPathAck,
    guarded: GuardedPath,
    physical: PhysicalPath,
    file_use: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RemovalState {
    Prepared,
    MutationStarted,
}

#[derive(Debug)]
struct RemovalEntry {
    ack: ExecutionPathAck,
    guarded: GuardedPath,
    physical: PhysicalPath,
    force: bool,
    state: RemovalState,
}

struct RemovalRequest<'a> {
    operation_id: &'a str,
    guard: &'a RootGuard,
    guarded: GuardedPath,
    force: bool,
}

struct UseRequest<'a> {
    use_id: &'a str,
    guard: &'a RootGuard,
    guarded: GuardedPath,
    file_use: bool,
}

struct RemovalVerification<'a> {
    operation_id: &'a str,
    ack: ExecutionPathAck,
    guard: &'a RootGuard,
    requested: &'a GuardedPath,
    force: bool,
}

#[derive(Debug, Default)]
struct RegistryState {
    uses: HashMap<String, UseEntry>,
    removals: HashMap<String, RemovalEntry>,
}

/// In-memory physical-path protection shared by all services in one daemon.
///
/// Entries are intentionally retained until an explicit release. A dropped
/// caller, cancelled request, or daemon-side timeout never releases protection.
/// Use admission checks removal entries, not other uses: uses may overlap, and
/// their evidence is not probed. Removal admission checks both collections.
pub struct ExecutionPathRegistry {
    epoch: Uuid,
    capacity: usize,
    state: Mutex<RegistryState>,
}

impl fmt::Debug for ExecutionPathRegistry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (uses, removals) = self
            .state
            .try_lock()
            .map_or((0, 0), |state| (state.uses.len(), state.removals.len()));
        formatter
            .debug_struct("ExecutionPathRegistry")
            .field("epoch", &self.epoch)
            .field("capacity", &self.capacity)
            .field("use_count", &uses)
            .field("removal_count", &removals)
            .finish()
    }
}

impl ExecutionPathRegistry {
    /// Creates a registry with the daemon's fixed bounded capacity.
    pub fn new() -> Self {
        Self {
            epoch: Uuid::new_v4(),
            capacity: DEFAULT_CAPACITY,
            state: Mutex::new(RegistryState::default()),
        }
    }

    #[cfg(test)]
    fn with_capacity_for_tests(capacity: usize) -> Self {
        Self {
            epoch: Uuid::new_v4(),
            capacity,
            state: Mutex::new(RegistryState::default()),
        }
    }

    pub const fn epoch(&self) -> Uuid {
        self.epoch
    }

    /// Captures the private physical proof for a daemon-owned process cwd.
    pub fn capture_path_proof(
        &self,
        guard: &RootGuard,
        path: &str,
    ) -> Result<ExecutionPathPathProof, ExecutionPathError> {
        let guarded = guard
            .resolve(path)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        let topology = current_topology()?;
        let physical = observe_path(&guarded, Arc::clone(&topology), false)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        physical.validate_against(&topology).map_err(map_physical)?;

        Ok(ExecutionPathPathProof { guarded, physical })
    }

    /// Records a use before an acknowledgement is returned to the caller.
    pub fn register_use(
        &self,
        use_id: &str,
        guard: &RootGuard,
        path: &str,
    ) -> Result<ExecutionPathAck, ExecutionPathError> {
        let mut state = self.lock()?;
        let guarded = guard
            .resolve(path)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        self.register_use_locked(
            &mut state,
            UseRequest {
                use_id,
                guard,
                guarded,
                file_use: false,
            },
        )
    }

    /// Records a regular-file use, including an initially missing write target.
    pub fn register_file_use(
        &self,
        use_id: &str,
        guard: &RootGuard,
        path: &str,
    ) -> Result<ExecutionPathAck, ExecutionPathError> {
        let mut state = self.lock()?;
        let guarded = guard
            .resolve_file(path)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        ensure_file_path(&guarded)?;
        self.register_use_locked(
            &mut state,
            UseRequest {
                use_id,
                guard,
                guarded,
                file_use: true,
            },
        )
    }

    fn register_use_locked(
        &self,
        state: &mut RegistryState,
        request: UseRequest<'_>,
    ) -> Result<ExecutionPathAck, ExecutionPathError> {
        let UseRequest {
            use_id,
            guard,
            guarded,
            file_use,
        } = request;
        validate_identifier(use_id)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        if let Some(existing) = state.uses.get(use_id) {
            return if existing.guarded.canonical == guarded.canonical
                && existing.file_use == file_use
            {
                Ok(existing.ack)
            } else {
                Err(ExecutionPathError::IdentifierConflict)
            };
        }
        ensure_capacity(state, self.capacity)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        verify_active_removal_guards(state, guard)?;
        let topology = current_topology()?;
        let physical = observe_path(&guarded, Arc::clone(&topology), file_use)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        physical.validate_against(&topology).map_err(map_physical)?;
        for removal in state.removals.values() {
            if physical
                .overlaps_against(&removal.physical, &topology)
                .map_err(map_physical)?
            {
                return Err(ExecutionPathError::RemovalConflict);
            }
        }
        let ack = self.new_ack();
        state.uses.insert(
            use_id.to_owned(),
            UseEntry {
                ack,
                guarded,
                physical,
                file_use,
            },
        );
        Ok(ack)
    }

    /// Records a removal reservation before the owner can dispatch Git.
    pub fn prepare_removal(
        &self,
        operation_id: &str,
        guard: &RootGuard,
        path: &str,
        force: bool,
    ) -> Result<ExecutionPathAck, ExecutionPathError> {
        let mut state = self.lock()?;
        let guarded = guard
            .resolve(path)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        self.prepare_removal_locked(
            &mut state,
            RemovalRequest {
                operation_id,
                guard,
                guarded,
                force,
            },
        )
    }

    fn prepare_removal_locked(
        &self,
        state: &mut RegistryState,
        request: RemovalRequest<'_>,
    ) -> Result<ExecutionPathAck, ExecutionPathError> {
        let RemovalRequest {
            operation_id,
            guard,
            guarded,
            force,
        } = request;
        validate_identifier(operation_id)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        if let Some(existing) = state.removals.get(operation_id) {
            return if existing.guarded.canonical == guarded.canonical && existing.force == force {
                Ok(existing.ack)
            } else {
                Err(ExecutionPathError::IdentifierConflict)
            };
        }
        ensure_capacity(state, self.capacity)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        verify_active_use_guards(state, guard)?;
        verify_active_removal_guards(state, guard)?;
        let topology = current_topology()?;
        let physical = observe_path(&guarded, Arc::clone(&topology), false)?;
        guard
            .verify_unchanged(&guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        physical.validate_against(&topology).map_err(map_physical)?;
        physical
            .ensure_unmounted_against(&topology)
            .map_err(map_physical)?;
        for use_entry in state.uses.values() {
            if physical
                .overlaps_against(&use_entry.physical, &topology)
                .map_err(map_physical)?
            {
                return Err(ExecutionPathError::UseConflict);
            }
        }
        for removal in state.removals.values() {
            if physical
                .overlaps_against(&removal.physical, &topology)
                .map_err(map_physical)?
            {
                return Err(ExecutionPathError::RemovalConflict);
            }
        }
        let ack = self.new_ack();
        state.removals.insert(
            operation_id.to_owned(),
            RemovalEntry {
                ack,
                guarded,
                physical,
                force,
                state: RemovalState::Prepared,
            },
        );
        Ok(ack)
    }

    /// Revalidates one use and binds the acknowledgement to the requested raw path.
    pub fn verify_use_for_path(
        &self,
        ack: ExecutionPathAck,
        guard: &RootGuard,
        requested: &str,
    ) -> Result<(), ExecutionPathError> {
        self.check_epoch(ack)?;
        let state = self.lock()?;
        let requested = guard
            .resolve(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        Self::verify_use_locked(&state, ack, guard, &requested, false)
    }

    /// Revalidates a regular-file use, including a target that may now exist.
    pub fn verify_file_use_for_path(
        &self,
        ack: ExecutionPathAck,
        guard: &RootGuard,
        requested: &str,
    ) -> Result<(), ExecutionPathError> {
        self.check_epoch(ack)?;
        let state = self.lock()?;
        let requested = guard
            .resolve_file(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        ensure_file_path(&requested)?;
        Self::verify_use_locked(&state, ack, guard, &requested, true)
    }

    /// Verifies an exact file use or a physically contained directory read.
    pub fn verify_read_use_for_path(
        &self,
        ack: ExecutionPathAck,
        guard: &RootGuard,
        requested: &str,
    ) -> Result<(), ExecutionPathError> {
        self.check_epoch(ack)?;
        let state = self.lock()?;
        let requested = guard
            .resolve_file(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        ensure_file_path(&requested)?;
        let key = find_use_key(&state, ack).ok_or(ExecutionPathError::UseNotFound)?;
        let entry = state
            .uses
            .get(&key)
            .ok_or(ExecutionPathError::UseNotFound)?;
        Self::verify_use_locked(&state, ack, guard, &entry.guarded, true)?;
        if requested.canonical == entry.guarded.canonical {
            return Ok(());
        }
        if entry.guarded.kind != PathKind::Directory
            || !requested.canonical.starts_with(&entry.guarded.canonical)
        {
            return Err(ExecutionPathError::RequestMismatch);
        }
        guard
            .verify_unchanged(&requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        let topology = current_topology()?;
        let physical = observe_path(&requested, topology.clone(), true)?;
        if !entry
            .physical
            .contains_against(&physical, &topology)
            .map_err(map_physical)?
        {
            return Err(ExecutionPathError::RequestMismatch);
        }
        Ok(())
    }

    fn verify_use_locked(
        state: &RegistryState,
        ack: ExecutionPathAck,
        guard: &RootGuard,
        requested: &GuardedPath,
        file_use: bool,
    ) -> Result<(), ExecutionPathError> {
        let key = find_use_key(state, ack).ok_or(ExecutionPathError::UseNotFound)?;
        let use_entry = state
            .uses
            .get(&key)
            .ok_or(ExecutionPathError::UseNotFound)?;
        ensure_requested_path(&use_entry.guarded, requested, use_entry.file_use, file_use)?;
        guard
            .verify_unchanged(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        guard
            .verify_unchanged(&use_entry.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        verify_active_removal_guards(state, guard)?;
        let topology = current_topology()?;
        use_entry
            .physical
            .validate_against(&topology)
            .map_err(map_physical)?;
        for removal in state.removals.values() {
            if use_entry
                .physical
                .overlaps_against(&removal.physical, &topology)
                .map_err(map_physical)?
            {
                return Err(ExecutionPathError::RemovalConflict);
            }
        }
        guard
            .verify_unchanged(&use_entry.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)
    }

    /// Revalidates a removal and binds its acknowledgement to the operation, path, and force mode.
    pub fn verify_removal_for_path(
        &self,
        request: &RemovalVerificationRequest<'_>,
    ) -> Result<(), ExecutionPathError> {
        self.check_epoch(request.ack)?;
        validate_identifier(request.operation_id)?;
        let mut state = self.lock()?;
        let requested = request
            .guard
            .resolve(request.path)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        Self::verify_removal_locked(
            &mut state,
            &RemovalVerification {
                operation_id: request.operation_id,
                ack: request.ack,
                guard: request.guard,
                requested: &requested,
                force: request.force,
            },
        )
    }

    fn verify_removal_locked(
        state: &mut RegistryState,
        request: &RemovalVerification<'_>,
    ) -> Result<(), ExecutionPathError> {
        let operation_id = request.operation_id;
        let ack = request.ack;
        let guard = request.guard;
        let requested = request.requested;
        let force = request.force;
        let key = find_removal_key(state, ack).ok_or(ExecutionPathError::RemovalNotFound)?;
        if key != operation_id {
            return Err(ExecutionPathError::RequestMismatch);
        }
        let removal = state
            .removals
            .get(&key)
            .ok_or(ExecutionPathError::RemovalNotFound)?;
        if removal.state == RemovalState::MutationStarted {
            return Err(ExecutionPathError::RemovalStarted);
        }
        ensure_requested_path(&removal.guarded, requested, false, false)?;
        if removal.force != force {
            return Err(ExecutionPathError::RequestMismatch);
        }
        guard
            .verify_unchanged(requested)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        guard
            .verify_unchanged(&removal.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        verify_active_use_guards(state, guard)?;
        verify_active_removal_guards(state, guard)?;
        let topology = current_topology()?;
        removal
            .physical
            .ensure_unmounted_against(&topology)
            .map_err(map_physical)?;
        for use_entry in state.uses.values() {
            if removal
                .physical
                .overlaps_against(&use_entry.physical, &topology)
                .map_err(map_physical)?
            {
                return Err(ExecutionPathError::UseConflict);
            }
        }
        for (other_key, other_removal) in &state.removals {
            if other_key != &key
                && removal
                    .physical
                    .overlaps_against(&other_removal.physical, &topology)
                    .map_err(map_physical)?
            {
                return Err(ExecutionPathError::RemovalConflict);
            }
        }
        guard
            .verify_unchanged(&removal.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
        state
            .removals
            .get_mut(&key)
            .ok_or(ExecutionPathError::RemovalNotFound)?
            .state = RemovalState::MutationStarted;
        Ok(())
    }

    /// Releases a use only when the caller presents the current epoch and evidence id.
    pub fn release_use(&self, ack: ExecutionPathAck) -> Result<(), ExecutionPathError> {
        self.release_use_inner(ack)
    }

    fn release_use_inner(&self, ack: ExecutionPathAck) -> Result<(), ExecutionPathError> {
        self.check_epoch(ack)?;
        let mut state = self.lock()?;
        let key = find_use_key(&state, ack).ok_or(ExecutionPathError::UseNotFound)?;
        state.uses.remove(&key);
        Ok(())
    }

    /// Releases a removal only when the caller presents the current epoch and evidence id.
    pub fn release_removal(&self, ack: ExecutionPathAck) -> Result<(), ExecutionPathError> {
        self.release_removal_inner(ack)
    }

    fn release_removal_inner(&self, ack: ExecutionPathAck) -> Result<(), ExecutionPathError> {
        self.check_epoch(ack)?;
        let mut state = self.lock()?;
        let key = find_removal_key(&state, ack).ok_or(ExecutionPathError::RemovalNotFound)?;
        state.removals.remove(&key);
        Ok(())
    }

    fn new_ack(&self) -> ExecutionPathAck {
        ExecutionPathAck {
            epoch: self.epoch,
            evidence_id: Uuid::new_v4(),
        }
    }

    fn check_epoch(&self, ack: ExecutionPathAck) -> Result<(), ExecutionPathError> {
        (ack.epoch == self.epoch)
            .then_some(())
            .ok_or(ExecutionPathError::StaleEpoch)
    }

    fn lock(&self) -> Result<MutexGuard<'_, RegistryState>, ExecutionPathError> {
        match self.state.try_lock() {
            Ok(state) => Ok(state),
            Err(TryLockError::WouldBlock | TryLockError::Poisoned(_)) => {
                Err(ExecutionPathError::Busy)
            }
        }
    }
}

impl Default for ExecutionPathRegistry {
    fn default() -> Self {
        Self::new()
    }
}

const fn validate_identifier(identifier: &str) -> Result<(), ExecutionPathError> {
    if identifier.is_empty() || identifier.len() > MAX_IDENTIFIER_BYTES {
        Err(ExecutionPathError::InvalidIdentifier)
    } else {
        Ok(())
    }
}

fn ensure_capacity(state: &RegistryState, capacity: usize) -> Result<(), ExecutionPathError> {
    (state.uses.len() + state.removals.len() < capacity)
        .then_some(())
        .ok_or(ExecutionPathError::Capacity)
}

fn ensure_requested_path(
    admitted: &GuardedPath,
    requested: &GuardedPath,
    admitted_file: bool,
    requested_file: bool,
) -> Result<(), ExecutionPathError> {
    let requested_kind_ok = if requested_file {
        matches!(
            requested.kind,
            PathKind::Directory | PathKind::File | PathKind::Missing
        )
    } else {
        requested.kind == PathKind::Directory
    };
    if admitted.canonical != requested.canonical
        || admitted_file != requested_file
        || !requested_kind_ok
    {
        Err(ExecutionPathError::RequestMismatch)
    } else {
        Ok(())
    }
}

fn ensure_file_path(guarded: &GuardedPath) -> Result<(), ExecutionPathError> {
    if guarded.is_link || guarded.path != guarded.canonical {
        return Err(ExecutionPathError::PathAdmissionChanged);
    }
    if matches!(
        guarded.kind,
        PathKind::Directory | PathKind::File | PathKind::Missing
    ) {
        Ok(())
    } else {
        Err(ExecutionPathError::PhysicalEvidenceUnavailable)
    }
}

fn verify_active_use_guards(
    state: &RegistryState,
    guard: &RootGuard,
) -> Result<(), ExecutionPathError> {
    for entry in state.uses.values() {
        guard
            .verify_unchanged(&entry.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
    }
    Ok(())
}

fn verify_active_removal_guards(
    state: &RegistryState,
    guard: &RootGuard,
) -> Result<(), ExecutionPathError> {
    for entry in state.removals.values() {
        guard
            .verify_unchanged(&entry.guarded)
            .map_err(|_| ExecutionPathError::PathAdmissionChanged)?;
    }
    Ok(())
}

fn current_topology() -> Result<Arc<MountTopology>, ExecutionPathError> {
    MountTopology::current().map(Arc::new).map_err(map_physical)
}

fn observe_path(
    guarded: &GuardedPath,
    topology: Arc<MountTopology>,
    file_use: bool,
) -> Result<PhysicalPath, ExecutionPathError> {
    if file_use {
        match guarded.kind {
            PathKind::Directory => {
                PhysicalPath::observe_against(&guarded.canonical, topology).map_err(map_physical)
            }
            PathKind::File | PathKind::Missing => {
                PhysicalPath::observe_file_against(&guarded.canonical, topology)
                    .map_err(map_physical)
            }
            PathKind::Other => Err(ExecutionPathError::PhysicalEvidenceUnavailable),
        }
    } else {
        match guarded.kind {
            PathKind::Directory => {
                PhysicalPath::observe_against(&guarded.canonical, topology).map_err(map_physical)
            }
            PathKind::Missing => Err(ExecutionPathError::DirectoryMissing),
            PathKind::File | PathKind::Other => Err(ExecutionPathError::NotDirectory),
        }
    }
}

const fn map_physical(error: PhysicalPathError) -> ExecutionPathError {
    match error {
        PhysicalPathError::DirectoryMissing => ExecutionPathError::DirectoryMissing,
        PhysicalPathError::NotDirectory => ExecutionPathError::NotDirectory,
        PhysicalPathError::DirectoryChanged => ExecutionPathError::PhysicalPathChanged,
        PhysicalPathError::TopologyChanged => ExecutionPathError::TopologyChanged,
        PhysicalPathError::MountedTarget => ExecutionPathError::MountedTarget,
        PhysicalPathError::NestedMount => ExecutionPathError::NestedMount,
        PhysicalPathError::InvalidPath => ExecutionPathError::PathAdmissionChanged,
        PhysicalPathError::MountTopologyUnavailable
        | PhysicalPathError::MountInfoTooLarge
        | PhysicalPathError::MountInfoEntryLimit
        | PhysicalPathError::MalformedMountInfo
        | PhysicalPathError::IncompleteMountInfo
        | PhysicalPathError::AmbiguousMountInfo
        | PhysicalPathError::DirectoryUnavailable
        | PhysicalPathError::Unsupported
        | PhysicalPathError::IdentityUnavailable
        | PhysicalPathError::NotRegularFile => ExecutionPathError::PhysicalEvidenceUnavailable,
    }
}

fn find_use_key(state: &RegistryState, ack: ExecutionPathAck) -> Option<String> {
    state
        .uses
        .iter()
        .find_map(|(key, entry)| (entry.ack == ack).then(|| key.clone()))
}

fn find_removal_key(state: &RegistryState, ack: ExecutionPathAck) -> Option<String> {
    state
        .removals
        .iter()
        .find_map(|(key, entry)| (entry.ack == ack).then(|| key.clone()))
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    use super::*;

    struct Fixture {
        directory: tempfile::TempDir,
        guard: RootGuard,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            Self {
                guard: RootGuard::new(&[format!("{}/**", root.display())]),
                directory,
            }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.directory.path().join(name)
        }

        fn directory(&self, name: &str) -> PathBuf {
            let path = self.path(name);
            fs::create_dir_all(&path).unwrap();
            path
        }

        fn register_use(
            &self,
            registry: &ExecutionPathRegistry,
            use_id: &str,
            path: &Path,
        ) -> ExecutionPathAck {
            registry
                .register_use(use_id, &self.guard, path.to_str().unwrap())
                .unwrap()
        }

        fn prepare_removal(
            &self,
            registry: &ExecutionPathRegistry,
            operation_id: &str,
            path: &Path,
            force: bool,
        ) -> ExecutionPathAck {
            registry
                .prepare_removal(operation_id, &self.guard, path.to_str().unwrap(), force)
                .unwrap()
        }

        fn removal_request<'a>(
            &'a self,
            operation_id: &'a str,
            ack: ExecutionPathAck,
            path: &'a Path,
            force: bool,
        ) -> RemovalVerificationRequest<'a> {
            RemovalVerificationRequest {
                operation_id,
                ack,
                guard: &self.guard,
                path: path.to_str().unwrap(),
                force,
            }
        }
    }

    #[test]
    fn use_first_blocks_removal() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        fixture.register_use(&registry, "use-1", &target);

        assert_eq!(
            registry
                .prepare_removal("remove-1", &fixture.guard, target.to_str().unwrap(), false)
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );
    }

    #[test]
    fn startup_path_proof_rejects_replaced_directory() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        let proof = registry
            .capture_path_proof(&fixture.guard, target.to_str().unwrap())
            .unwrap();

        let moved = fixture.path("moved");
        fs::rename(&target, &moved).unwrap();
        fs::create_dir(&target).unwrap();

        assert_eq!(
            proof.verify(&fixture.guard, target.to_str().unwrap()),
            Err(ExecutionPathError::PhysicalPathChanged)
        );
    }

    #[test]
    fn removal_first_blocks_use() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        fixture.prepare_removal(&registry, "remove-1", &target, false);

        assert_eq!(
            registry
                .register_use("use-1", &fixture.guard, target.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::RemovalConflict
        );
    }

    #[test]
    fn unrelated_directories_are_allowed() {
        let fixture = Fixture::new();
        let left = fixture.directory("left");
        let right = fixture.directory("right");
        let registry = ExecutionPathRegistry::new();
        fixture.register_use(&registry, "use-1", &left);

        let removal = fixture.prepare_removal(&registry, "remove-1", &right, false);
        registry
            .verify_removal_for_path(&fixture.removal_request("remove-1", removal, &right, false))
            .unwrap();
    }

    #[test]
    fn physical_overlap_is_symmetric_and_prefix_aware() {
        let fixture = Fixture::new();
        let ancestor = fixture.directory("app");
        let descendant = fixture.directory("app/subtree");
        let similar_prefix = fixture.directory("application");

        let registry = ExecutionPathRegistry::new();
        fixture.register_use(&registry, "ancestor", &ancestor);
        assert_eq!(
            registry
                .prepare_removal(
                    "descendant-removal",
                    &fixture.guard,
                    descendant.to_str().unwrap(),
                    false,
                )
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );

        let reverse = ExecutionPathRegistry::new();
        fixture.register_use(&reverse, "descendant", &descendant);
        assert_eq!(
            reverse
                .prepare_removal(
                    "ancestor-removal",
                    &fixture.guard,
                    ancestor.to_str().unwrap(),
                    false,
                )
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );

        let unrelated = ExecutionPathRegistry::new();
        fixture.register_use(&unrelated, "similar-prefix", &similar_prefix);
        let removal = unrelated
            .prepare_removal(
                "app-removal",
                &fixture.guard,
                ancestor.to_str().unwrap(),
                false,
            )
            .unwrap();
        unrelated
            .verify_removal_for_path(&fixture.removal_request(
                "app-removal",
                removal,
                &ancestor,
                false,
            ))
            .unwrap();
    }

    #[test]
    fn identifiers_bind_to_canonical_path_and_force_choice() {
        let fixture = Fixture::new();
        let first = fixture.directory("first");
        let second = fixture.directory("second");
        let registry = ExecutionPathRegistry::new();
        let first_ack = fixture.register_use(&registry, "same-use", &first);
        assert_eq!(
            registry
                .register_use("same-use", &fixture.guard, first.to_str().unwrap())
                .unwrap(),
            first_ack
        );
        assert_eq!(
            registry
                .register_use("same-use", &fixture.guard, second.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::IdentifierConflict
        );

        let removal = fixture.prepare_removal(&registry, "same-removal", &second, false);
        assert_eq!(
            registry
                .prepare_removal(
                    "same-removal",
                    &fixture.guard,
                    second.to_str().unwrap(),
                    true,
                )
                .unwrap_err(),
            ExecutionPathError::IdentifierConflict
        );
        assert_eq!(
            registry
                .prepare_removal(
                    "same-removal",
                    &fixture.guard,
                    second.to_str().unwrap(),
                    false,
                )
                .unwrap(),
            removal
        );
    }

    #[test]
    fn duplicate_removal_start_refuses_a_second_git_process() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        let removal = fixture.prepare_removal(&registry, "remove-1", &target, false);

        registry
            .verify_removal_for_path(&fixture.removal_request("remove-1", removal, &target, false))
            .unwrap();
        assert_eq!(
            registry
                .verify_removal_for_path(
                    &fixture.removal_request("remove-1", removal, &target, false,)
                )
                .unwrap_err(),
            ExecutionPathError::RemovalStarted
        );
    }

    #[test]
    fn verification_binds_the_acknowledgement_to_the_requested_path() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let other = fixture.directory("other");
        let registry = ExecutionPathRegistry::new();
        let ack = fixture.register_use(&registry, "use-1", &target);

        assert_eq!(
            registry
                .verify_use_for_path(ack, &fixture.guard, other.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::RequestMismatch
        );
        registry
            .verify_use_for_path(ack, &fixture.guard, target.to_str().unwrap())
            .unwrap();
    }

    #[test]
    fn active_proof_revocation_refuses_new_conflicting_admission() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let other = fixture.directory("other");
        let registry = ExecutionPathRegistry::new();
        fixture.prepare_removal(&registry, "remove-1", &target, false);
        let narrow_guard = RootGuard::new(&[format!("{}/**", other.display())]);

        assert_eq!(
            registry
                .register_use("use-1", &narrow_guard, other.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::PathAdmissionChanged
        );
    }

    #[test]
    fn removal_start_binds_force_choice() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        let ack = fixture.prepare_removal(&registry, "remove-1", &target, false);

        assert_eq!(
            registry
                .verify_removal_for_path(&fixture.removal_request("remove-1", ack, &target, true))
                .unwrap_err(),
            ExecutionPathError::RequestMismatch
        );
        registry
            .verify_removal_for_path(&fixture.removal_request("remove-1", ack, &target, false))
            .unwrap();
    }

    #[test]
    fn stale_epoch_cannot_release_or_verify_protection() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let first = ExecutionPathRegistry::new();
        let use_ack = fixture.register_use(&first, "use-1", &target);
        let removal_ack = first
            .prepare_removal(
                "remove-1",
                &fixture.guard,
                fixture.path("other").to_str().unwrap(),
                false,
            )
            .err();
        assert_eq!(removal_ack, Some(ExecutionPathError::DirectoryMissing));

        let restarted = ExecutionPathRegistry::new();
        assert_eq!(
            restarted.release_use(use_ack),
            Err(ExecutionPathError::StaleEpoch)
        );
        assert_eq!(
            first.verify_use_for_path(use_ack, &fixture.guard, target.to_str().unwrap()),
            Ok(())
        );
    }

    #[test]
    fn dropping_a_caller_does_not_release_its_use() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let registry = ExecutionPathRegistry::new();
        let _ack = fixture.register_use(&registry, "use-1", &target);

        assert_eq!(
            registry
                .prepare_removal("remove-1", &fixture.guard, target.to_str().unwrap(), false)
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );
    }

    #[test]
    fn capacity_refuses_without_evicting_active_entries() {
        let fixture = Fixture::new();
        let first = fixture.directory("first");
        let second = fixture.directory("second");
        let registry = ExecutionPathRegistry::with_capacity_for_tests(1);
        let first_ack = fixture.register_use(&registry, "use-1", &first);

        assert_eq!(
            registry
                .register_use("use-2", &fixture.guard, second.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::Capacity
        );
        registry
            .verify_use_for_path(first_ack, &fixture.guard, first.to_str().unwrap())
            .unwrap();
        registry.release_use(first_ack).unwrap();
        fixture.register_use(&registry, "use-2", &second);
    }

    #[test]
    fn replaced_directory_refuses_verification() {
        let fixture = Fixture::new();
        let target = fixture.directory("target");
        let moved = fixture.path("moved");
        let registry = ExecutionPathRegistry::new();
        let ack = fixture.register_use(&registry, "use-1", &target);

        fs::rename(&target, &moved).unwrap();
        fs::create_dir(&target).unwrap();

        assert_eq!(
            registry
                .verify_use_for_path(ack, &fixture.guard, target.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::PhysicalPathChanged
        );
    }

    #[test]
    fn file_use_protects_existing_file_and_conflicts_with_ancestor_removal() {
        let fixture = Fixture::new();
        let file = fixture.path("file");
        fs::write(&file, b"content").unwrap();
        let registry = ExecutionPathRegistry::new();
        let ack = registry
            .register_file_use("file-use", &fixture.guard, file.to_str().unwrap())
            .unwrap();
        registry
            .verify_file_use_for_path(ack, &fixture.guard, file.to_str().unwrap())
            .unwrap();

        assert_eq!(
            registry
                .prepare_removal(
                    "ancestor-removal",
                    &fixture.guard,
                    fixture.directory.path().to_str().unwrap(),
                    false,
                )
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );
    }

    #[test]
    fn directory_read_use_allows_children_but_not_siblings_or_mutations() {
        let fixture = Fixture::new();
        let directory = fixture.directory("tree");
        let nested = fixture.directory("tree/nested");
        let child = fixture.path("tree/nested/file");
        fs::write(&child, b"content").unwrap();
        let sibling = fixture.directory("tree-sibling");
        let registry = ExecutionPathRegistry::new();
        let ack = registry
            .register_file_use("read-tree", &fixture.guard, directory.to_str().unwrap())
            .unwrap();
        for path in [&directory, &nested, &child] {
            registry
                .verify_read_use_for_path(ack, &fixture.guard, path.to_str().unwrap())
                .unwrap();
        }
        assert_eq!(
            registry
                .verify_read_use_for_path(ack, &fixture.guard, sibling.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::RequestMismatch
        );
        assert_eq!(
            registry
                .verify_file_use_for_path(ack, &fixture.guard, child.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::RequestMismatch
        );
        let file_ack = registry
            .register_file_use("read-file", &fixture.guard, child.to_str().unwrap())
            .unwrap();
        assert_eq!(
            registry
                .verify_read_use_for_path(file_ack, &fixture.guard, directory.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::RequestMismatch
        );
    }

    #[test]
    fn missing_file_use_survives_its_expected_creation() {
        let fixture = Fixture::new();
        let file = fixture.path("new-file");
        let registry = ExecutionPathRegistry::new();
        let ack = registry
            .register_file_use("file-use", &fixture.guard, file.to_str().unwrap())
            .unwrap();
        fs::write(&file, b"created").unwrap();
        registry
            .verify_file_use_for_path(ack, &fixture.guard, file.to_str().unwrap())
            .unwrap();
    }

    #[test]
    fn missing_file_use_conflicts_with_ancestor_removal() {
        let fixture = Fixture::new();
        let file = fixture.path("new-file");
        let registry = ExecutionPathRegistry::new();
        registry
            .register_file_use("file-use", &fixture.guard, file.to_str().unwrap())
            .unwrap();
        assert_eq!(
            registry
                .prepare_removal(
                    "ancestor-removal",
                    &fixture.guard,
                    fixture.directory.path().to_str().unwrap(),
                    false,
                )
                .unwrap_err(),
            ExecutionPathError::UseConflict
        );
    }

    #[test]
    fn file_use_rejects_symlink_and_non_file_targets() {
        let fixture = Fixture::new();
        let target = fixture.path("target");
        let outside = fixture.path("outside");
        fs::write(&outside, b"outside").unwrap();
        std::os::unix::fs::symlink(&outside, &target).unwrap();
        let registry = ExecutionPathRegistry::new();
        assert_eq!(
            registry
                .register_file_use("symlink", &fixture.guard, target.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::PathAdmissionChanged
        );

        let directory = fixture.directory("directory");
        let directory_ack = registry
            .register_file_use("directory", &fixture.guard, directory.to_str().unwrap())
            .unwrap();
        registry
            .verify_file_use_for_path(directory_ack, &fixture.guard, directory.to_str().unwrap())
            .unwrap();
    }

    #[test]
    fn exact_file_scope_admits_file_use() {
        let fixture = Fixture::new();
        let file = fixture.path("exact-file");
        fs::write(&file, b"content").unwrap();
        let guard = RootGuard::new(&[file.to_str().unwrap().to_owned()]);
        let registry = ExecutionPathRegistry::new();
        registry
            .register_file_use("file-use", &guard, file.to_str().unwrap())
            .unwrap();
    }

    #[test]
    fn exact_directory_scope_admits_metadata_but_not_recursive_use() {
        let fixture = Fixture::new();
        let directory = fixture.directory("exact-directory");
        let guard = RootGuard::new(&[directory.to_str().unwrap().to_owned()]);
        let registry = ExecutionPathRegistry::new();
        registry
            .register_file_use("metadata", &guard, directory.to_str().unwrap())
            .unwrap();
        assert_eq!(
            registry
                .register_use("recursive", &guard, directory.to_str().unwrap())
                .unwrap_err(),
            ExecutionPathError::PathAdmissionChanged
        );
    }

    #[test]
    fn missing_file_siblings_do_not_conflict_with_one_another_or_unrelated_removal() {
        let fixture = Fixture::new();
        let left = fixture.path("left-file");
        let right = fixture.directory("right");
        let registry = ExecutionPathRegistry::new();
        registry
            .register_file_use("file-use", &fixture.guard, left.to_str().unwrap())
            .unwrap();
        registry
            .prepare_removal(
                "right-removal",
                &fixture.guard,
                right.to_str().unwrap(),
                false,
            )
            .unwrap();
    }
}
