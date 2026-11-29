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

/// The on-disk shape, read leniently enough to name a removed setting.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct RawConfig {
    paths: Option<Vec<String>>,
    roots: Option<Vec<String>>,
    limits: Limits,
}

impl RawConfig {
    fn into_config(self, file: &Path) -> Result<Config, ConfigError> {
        if self.roots.is_some() {
            return Err(ConfigError::Invalid(format!(
                "{} uses the removed `roots` setting. Run `llame-machine paths migrate` to convert it to `paths`.",
                file.display()
            )));
        }
        Ok(Config {
            paths: self.paths.unwrap_or_default(),
            limits: self.limits,
        })
    }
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

/// The file's text, or `None` when it does not exist.
fn read(file: &Path) -> Result<Option<String>, ConfigError> {
    match fs::read_to_string(file) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(ConfigError::Read {
            path: file.to_path_buf(),
            source,
        }),
    }
}

impl Config {
    /// The configuration on disk; a missing file is the empty default.
    pub fn load(file: &Path) -> Result<Self, ConfigError> {
        let Some(text) = read(file)? else {
            return Ok(Self::default());
        };
        let raw: RawConfig = toml::from_str(&text).map_err(|error| ConfigError::Parse {
            path: file.to_path_buf(),
            message: error.to_string(),
        })?;
        let config = raw.into_config(file)?;
        config.validate()?;
        Ok(config)
    }

    /// The configuration a legacy `roots` setting becomes, or `None` when the
    /// file already uses `paths`. The caller backs up the file, then saves.
    pub fn migrate(file: &Path) -> Result<Option<Self>, ConfigError> {
        let Some(text) = read(file)? else {
            return Ok(None);
        };
        let raw: RawConfig = toml::from_str(&text).map_err(|error| ConfigError::Parse {
            path: file.to_path_buf(),
            message: error.to_string(),
        })?;
        let Some(roots) = raw.roots else {
            return Ok(None);
        };
        if raw.paths.is_some() {
            return Err(ConfigError::Invalid(format!(
                "{} uses both `roots` and `paths`; remove one before migration",
                file.display()
            )));
        }
        let mut paths = Vec::with_capacity(roots.len());
        for root in roots {
            if !root.starts_with('/') || root.contains('\0') {
                return Err(ConfigError::Invalid(format!(
                    "root {root:?} is not an absolute path"
                )));
            }
            paths.push(
                PathEntry {
                    path: crate::guard::normalize(Path::new(&root)),
                    recursive: true,
                }
                .text(),
            );
        }
        let config = Self {
            paths,
            limits: raw.limits,
        };
        config.validate()?;
        Ok(Some(config))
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
    cached: Mutex<(Option<SystemTime>, Arc<Config>)>,
}

impl ConfigHandle {
    pub fn open(file: PathBuf) -> Result<Self, ConfigError> {
        let mtime = modified(&file);
        let config = Config::load(&file)?;
        Ok(Self {
            file,
            cached: Mutex::new((mtime, Arc::new(config))),
        })
    }

    /// The current configuration. A file that changed into an invalid one keeps
    /// the last valid configuration.
    pub fn current(&self) -> Arc<Config> {
        let mtime = modified(&self.file);
        let Ok(mut cached) = self.cached.lock() else {
            return Arc::new(Config::default());
        };
        if cached.0 != mtime
            && let Ok(config) = Config::load(&self.file)
        {
            *cached = (mtime, Arc::new(config));
        }
        Arc::clone(&cached.1)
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
    fn refuses_legacy_roots_and_names_the_migration() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "roots = [\"/srv\"]\n").unwrap();
        let error = Config::load(&file).unwrap_err().to_string();
        assert!(error.contains("paths migrate"), "{error}");
    }

    #[test]
    fn migration_translates_roots_and_keeps_limits() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(
            &file,
            "roots = [\"/\", \"/srv//work\"]\n[limits]\nmax_running_jobs = 3\njob_output_bytes = 7\n",
        )
        .unwrap();
        let migrated = Config::migrate(&file).unwrap().unwrap();
        assert_eq!(migrated.paths, vec!["/**", "/srv/work/**"]);
        assert_eq!(
            migrated.limits,
            Limits {
                max_running_jobs: 3,
                job_output_bytes: 7,
            }
        );
    }

    #[test]
    fn migration_keeps_literal_star_directory_scope() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        for root in ["/srv/**", "/srv/**/", "/srv/work/../**"] {
            fs::write(&file, format!("roots = [{root:?}]\n")).unwrap();
            let migrated = Config::migrate(&file).unwrap().unwrap();
            assert_eq!(migrated.paths, vec!["/srv/**/**"]);
            let guard = crate::guard::RootGuard::new(&migrated.paths);
            assert!(guard.resolve("/srv/sibling").is_err());
        }
    }

    #[test]
    fn migration_refuses_a_mixed_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "roots = [\"/srv\"]\npaths = [\"/srv/**\"]\n").unwrap();
        assert!(Config::migrate(&file).is_err());
    }

    #[test]
    fn migration_is_a_no_op_for_paths() {
        let dir = tempfile::tempdir().unwrap();
        let file = config_file(dir.path());
        fs::write(&file, "paths = [\"/srv/**\"]\n").unwrap();
        assert!(Config::migrate(&file).unwrap().is_none());
    }
}
