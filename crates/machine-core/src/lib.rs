//! State and rules shared by every Machine daemon service.

pub mod config;
pub mod facts;
pub mod guard;
pub mod idempotency;
pub mod instance;
pub mod paths;
pub mod refusal;
pub mod time;

use std::sync::Arc;

pub use config::{Config, ConfigHandle, Limits};
pub use guard::{GuardedPath, PathKind, RootGuard};
pub use idempotency::IdempotencyCache;
pub use paths::PathEntry;

/// What every service holds: the live configuration, the state directory, and
/// the configuration directory that selects the Machine instruction file.
#[derive(Clone, Debug)]
pub struct Context {
    pub config: Arc<ConfigHandle>,
    pub state_dir: std::path::PathBuf,
    pub config_dir: std::path::PathBuf,
}

impl Context {
    /// The Machine instruction file beside `config.toml`.
    pub fn instruction_file(&self) -> std::path::PathBuf {
        paths::instruction_file(&self.config_dir)
    }

    /// The effective entries: the configured ones, then the conventional
    /// Machine instruction file as an exact entry unless one already names it.
    pub fn entries(&self) -> Vec<PathEntry> {
        let mut entries: Vec<PathEntry> = self
            .config
            .current()
            .paths
            .iter()
            .filter_map(|path| PathEntry::parse(path))
            .collect();
        let instruction = self.instruction_file();
        if !entries.iter().any(|entry| entry.path == instruction) {
            entries.push(PathEntry {
                path: instruction,
                recursive: false,
            });
        }
        entries
    }

    /// The guard over the effective entries. The configuration is re-read when
    /// its file changed, so `paths add` applies to the next call.
    pub fn guard(&self) -> RootGuard {
        RootGuard::from_entries(&self.entries())
    }

    pub fn limits(&self) -> Limits {
        self.config.current().limits
    }
}
