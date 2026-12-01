//! `config.toml`: the Machine's registered paths and capacity limits.

use std::{
    fs, io,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

use serde::{Deserialize, Serialize};

use crate::paths::PathEntry;

/// The default number of jobs that may run at once. Fan-out protection only;
/// load control belongs to cgroups.
pub const DEFAULT_MAX_RUNNING_JOBS: u32 = 32;
/// The default bytes one job output stream may write to disk.
pub const DEFAULT_JOB_OUTPUT_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub max_running_jobs: u32,
    pub job_output_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_running_jobs: DEFAULT_MAX_RUNNING_JOBS,
            job_output_bytes: DEFAULT_JOB_OUTPUT_BYTES,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub paths: Vec<String>,
    pub limits: Limits,
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read {path}: {source}")]
    Read { path: PathBuf, source: io::Error },
    #[error("{path} is not a valid configuration: {message}")]
    Parse { path: PathBuf, message: String },
    #[error("cannot write {path}: {source}")]
    Write { path: PathBuf, source: io::Error },
    #[error("{0}")]
    Invalid(String),
}

pub fn config_file(config_dir: &Path) -> PathBuf {
    config_dir.join("config.toml")
}

impl Config {
    /// The configuration on disk; a missing file is the empty default.
    pub fn load(file: &Path) -> Result<Self, ConfigError> {
        let text = match fs::read_to_string(file) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(source) => {
                return Err(ConfigError::Read {
                    path: file.to_path_buf(),
                    source,
                });
            }
        };
        let config: Self = toml::from_str(&text).map_err(|error| ConfigError::Parse {
            path: file.to_path_buf(),
            message: error.to_string(),
        })?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        for path in &self.paths {
            if PathEntry::parse(path).is_none() {
                return Err(ConfigError::Invalid(format!(
                    "path {path:?} is not an absolute path"
                )));
            }
        }
        if self.limits.max_running_jobs == 0 {
            return Err(ConfigError::Invalid(
                "limits.max_running_jobs must be at least 1".into(),
            ));
        }
        Ok(())
    }

    /// Writes the configuration atomically, mode 0600, in a 0700 directory.
    pub fn save(&self, file: &Path) -> Result<(), ConfigError> {
        self.validate()?;
        let write_error = |source| ConfigError::Write {
            path: file.to_path_buf(),
            source,
        };
        let dir = file.parent().unwrap_or_else(|| Path::new("/"));
        fs::create_dir_all(dir).map_err(write_error)?;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        let text = toml::to_string_pretty(self)
            .map_err(|error| ConfigError::Invalid(error.to_string()))?;
        let temp = dir.join(format!(".config.{}.tmp", std::process::id()));
        {
            use std::io::Write;
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&temp)
                .map_err(write_error)?;
            out.write_all(text.as_bytes()).map_err(write_error)?;
            out.sync_all().map_err(write_error)?;
        }
        fs::rename(&temp, file).map_err(write_error)
    }
}

/// The configuration, re-read when the file's modification time changes.
#[derive(Debug)]
pub struct ConfigHandle {
    file: PathBuf,
    cached: Mutex<CachedConfig>,
}

#[derive(Debug)]
struct CachedConfig {
    observed_mtime: Option<SystemTime>,
    reload_pending: bool,
    value: Arc<Config>,
    generation: u64,
}

impl ConfigHandle {
    pub fn open(file: PathBuf) -> Result<Self, ConfigError> {
        let mtime = modified(&file);
        let config = Config::load(&file)?;
        Ok(Self {
            file,
            cached: Mutex::new(CachedConfig {
                observed_mtime: mtime,
                reload_pending: false,
                value: Arc::new(config),
                generation: 0,
            }),
        })
    }

    /// The current configuration. A file that changed into an invalid one keeps
    /// the last valid configuration.
    pub fn current(&self) -> Arc<Config> {
        self.current_with_generation().0
    }

    /// The current configuration and a monotonic generation that changes when
    /// the configuration file's observed modification time changes, including
    /// a change to an invalid file that leaves the last valid configuration in
    /// force. A successful retry also advances it when the mtime is unchanged.
    pub fn current_with_generation(&self) -> (Arc<Config>, u64) {
        let mtime = modified(&self.file);
        let Ok(mut cached) = self.cached.lock() else {
            return (Arc::new(Config::default()), 0);
        };
        let observed_changed = cached.observed_mtime != mtime;
        if observed_changed {
            cached.observed_mtime = mtime;
            cached.generation = cached.generation.wrapping_add(1);
        }
        if observed_changed || cached.reload_pending {
            match Config::load(&self.file) {
                Ok(config) => {
                    cached.value = Arc::new(config);
                    cached.reload_pending = false;
                    if !observed_changed {
                        cached.generation = cached.generation.wrapping_add(1);
                    }
                }
                Err(_) => cached.reload_pending = true,
            }
        }
        (Arc::clone(&cached.value), cached.generation)
    }

    pub fn file(&self) -> &Path {
        &self.file
    }
}

fn modified(file: &Path) -> Option<SystemTime> {
    fs::metadata(file).and_then(|meta| meta.modified()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_is_default_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        assert_eq!(Config::load(&file).unwrap(), Config::default());
        let config = Config {
            paths: vec!["/srv/**".into(), "/srv/notes.md".into()],
            limits: Limits::default(),
        };
        config.save(&file).unwrap();
        assert_eq!(Config::load(&file).unwrap(), config);
    }

    #[test]
    fn refuses_relative_path_and_unknown_keys() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"rel\"]\n").unwrap();
        assert!(Config::load(&file).is_err());
        fs::write(&file, "nope = 1\n").unwrap();
        assert!(Config::load(&file).is_err());
    }

    #[test]
    fn refuses_removed_roots_without_changing_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        for text in [
            "roots = [\"/srv\"]\n",
            "roots = [\"/srv\"]\npaths = [\"/srv/**\"]\n",
        ] {
            fs::write(&file, text).unwrap();
            let error = Config::load(&file).unwrap_err().to_string();
            assert!(error.contains("unknown field `roots`"), "{error}");
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
        }
    }

    #[test]
    fn generation_changes_for_a_to_b_to_a_reloads() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"/a/**\"]\n").unwrap();
        let initial_mtime = modified(&file).unwrap();
        let handle = ConfigHandle::open(file.clone()).unwrap();
        let (initial, generation_a) = handle.current_with_generation();
        assert_eq!(initial.paths, vec!["/a/**"]);

        let middle_mtime = initial_mtime + std::time::Duration::from_secs(1);
        write_with_mtime(&file, "paths = [\"/b/**\"]\n", middle_mtime);
        let (middle, generation_b) = handle.current_with_generation();
        assert_eq!(middle.paths, vec!["/b/**"]);
        assert!(generation_b > generation_a);

        let final_mtime = initial_mtime + std::time::Duration::from_secs(2);
        write_with_mtime(&file, "paths = [\"/a/**\"]\n", final_mtime);
        let (final_config, generation_final) = handle.current_with_generation();
        assert_eq!(final_config.paths, vec!["/a/**"]);
        assert!(generation_final > generation_b);
    }

    #[test]
    fn invalid_config_retries_after_repair_with_the_same_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"/a/**\"]\n").unwrap();
        let initial_mtime = modified(&file).unwrap();
        let handle = ConfigHandle::open(file.clone()).unwrap();
        let (initial, initial_generation) = handle.current_with_generation();
        assert_eq!(initial.paths, vec!["/a/**"]);

        let changed_mtime = initial_mtime + std::time::Duration::from_secs(1);
        write_with_mtime(&file, "paths = [\"relative\"]\n", changed_mtime);
        let (after_invalid, invalid_generation) = handle.current_with_generation();
        assert_eq!(after_invalid.paths, vec!["/a/**"]);
        assert!(invalid_generation > initial_generation);

        write_with_mtime(&file, "paths = [\"/b/**\"]\n", changed_mtime);
        let (repaired, repaired_generation) = handle.current_with_generation();
        assert_eq!(repaired.paths, vec!["/b/**"]);
        assert!(repaired_generation > invalid_generation);
    }

    #[test]
    fn config_reloads_when_mtime_returns_after_a_failed_observation() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"/a/**\"]\n").unwrap();
        let original_mtime = modified(&file).unwrap();
        let handle = ConfigHandle::open(file.clone()).unwrap();
        let (initial, _) = handle.current_with_generation();
        assert_eq!(initial.paths, vec!["/a/**"]);

        let changed_mtime = original_mtime + std::time::Duration::from_secs(1);
        write_with_mtime(&file, "paths = [\"relative\"]\n", changed_mtime);
        let (after_invalid, invalid_generation) = handle.current_with_generation();
        assert_eq!(after_invalid.paths, vec!["/a/**"]);

        write_with_mtime(&file, "paths = [\"/c/**\"]\n", original_mtime);
        let (repaired, repaired_generation) = handle.current_with_generation();
        assert_eq!(repaired.paths, vec!["/c/**"]);
        assert!(repaired_generation > invalid_generation);
    }

    #[test]
    fn config_reloads_after_invalid_observations_return_to_the_original_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"/a/**\"]\n").unwrap();
        let original_mtime = modified(&file).unwrap();
        let handle = ConfigHandle::open(file.clone()).unwrap();
        let (initial, _) = handle.current_with_generation();
        assert_eq!(initial.paths, vec!["/a/**"]);

        let changed_mtime = original_mtime + std::time::Duration::from_secs(1);
        write_with_mtime(&file, "paths = [\"relative-b\"]\n", changed_mtime);
        let (after_b_invalid, generation_b_invalid) = handle.current_with_generation();
        assert_eq!(after_b_invalid.paths, vec!["/a/**"]);

        write_with_mtime(&file, "paths = [\"relative-a\"]\n", original_mtime);
        let (after_a_invalid, generation_a_invalid) = handle.current_with_generation();
        assert_eq!(after_a_invalid.paths, vec!["/a/**"]);
        assert!(generation_a_invalid > generation_b_invalid);

        write_with_mtime(&file, "paths = [\"/c/**\"]\n", original_mtime);
        let (repaired, repaired_generation) = handle.current_with_generation();
        assert_eq!(repaired.paths, vec!["/c/**"]);
        assert!(repaired_generation > generation_a_invalid);
    }

    fn write_with_mtime(file: &Path, text: &str, mtime: SystemTime) {
        fs::write(file, text).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(file)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(mtime))
            .unwrap();
        assert_eq!(modified(file), Some(mtime));
    }
}
