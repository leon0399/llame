//! The command line: `attach --stdio`, the daemon itself, and local settings.

use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::ExitCode,
};

use anyhow::{Context as _, bail};
use clap::{Parser, Subcommand};
use machine_core::{
    Config,
    config::config_file,
    guard::normalize,
    paths::{self, PathEntry},
};
use rustix::fs::{FlockOperation, flock};

#[derive(Parser)]
#[command(name = "llame-machine", version = crate::identity::RELEASE_VERSION, about = "The llame Machine daemon")]
pub struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Relay gRPC on stdin and stdout to the running daemon, starting one first
    /// when none runs.
    Attach {
        /// Relay on stdin and stdout.
        #[arg(long, conflicts_with = "print_socket")]
        stdio: bool,
        /// Start the daemon if needed, print its socket path, and exit. For a
        /// local caller that connects to the socket itself.
        #[arg(long, conflicts_with = "stdio")]
        print_socket: bool,
    },
    /// Run the daemon in the foreground (normally started by `attach`).
    Daemon,
    /// Manage the paths this Machine serves.
    Paths {
        #[command(subcommand)]
        action: PathsAction,
    },
    /// Manage this Machine's capacity limits.
    Limits {
        #[command(subcommand)]
        action: LimitsAction,
    },
    /// Print identity: instance id, release, build id, protocol version.
    Info,
}

#[derive(Subcommand)]
enum PathsAction {
    /// Register an exact path, or a directory tree with --recursive.
    Add {
        path: PathBuf,
        #[arg(long)]
        recursive: bool,
    },
    /// Remove a registered exact path, or a directory tree with --recursive.
    Remove {
        path: PathBuf,
        #[arg(long)]
        recursive: bool,
    },
    /// List the registered paths in configuration order.
    List,
    /// Convert the removed `roots` setting to `paths`.
    Migrate,
}

#[derive(Clone, Copy, Subcommand)]
enum LimitsAction {
    Show,
    Set {
        #[arg(long)]
        max_running_jobs: Option<u32>,
        #[arg(long)]
        job_output_bytes: Option<u64>,
    },
}

fn out(text: &str) -> anyhow::Result<()> {
    std::io::stdout().write_all(text.as_bytes())?;
    Ok(())
}

pub fn run(cli: Cli) -> anyhow::Result<ExitCode> {
    match cli.command {
        Command::Attach { stdio: true, .. } => crate::attach::run(crate::attach::Mode::Stdio),
        Command::Attach {
            print_socket: true, ..
        } => crate::attach::run(crate::attach::Mode::PrintSocket),
        Command::Attach { .. } => bail!("attach needs --stdio or --print-socket"),
        Command::Daemon => Ok(crate::daemon::run()),
        Command::Paths { action } => paths_command(action),
        Command::Limits { action } => limits(action),
        Command::Info => {
            let identity = crate::identity::Identity::load()?;
            out(&format!(
                "release {}\nbuild {}\nprotocol {}\ninstance {}\n",
                identity.release_version,
                identity.build_id,
                identity.protocol_version,
                identity.instance_id
            ))?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn config_path() -> PathBuf {
    config_file(&paths::config_dir())
}

fn config_lock(file: &Path) -> anyhow::Result<fs::File> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }

    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(file.with_extension("lock"))?;
    flock(&lock, FlockOperation::LockExclusive)?;
    Ok(lock)
}

fn canonical_directory(directory: &Path) -> anyhow::Result<String> {
    let canonical = fs::canonicalize(directory)
        .with_context(|| format!("{} does not exist", directory.display()))?;
    if !canonical.is_dir() {
        bail!("{} is not a directory", canonical.display());
    }
    Ok(canonical.to_string_lossy().into_owned())
}

/// One CLI argument as a UTF-8 absolute path, normalized lexically.
fn absolute_path(raw: &str) -> anyhow::Result<String> {
    if !raw.starts_with('/') || raw.contains('\0') {
        bail!("{raw} is not an absolute path");
    }
    Ok(normalize(Path::new(raw)).to_string_lossy().into_owned())
}

/// Splits a terminal `/**` off one argument; `--recursive` does the same.
fn entry_argument(text: &str, recursive: bool) -> (&str, bool) {
    match text.strip_suffix("/**") {
        Some("") => ("/", true),
        Some(prefix) => (prefix, true),
        None => (text, recursive),
    }
}

fn path_text(path: &Path) -> anyhow::Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("a Machine path must be valid UTF-8"))
}

fn paths_command(action: PathsAction) -> anyhow::Result<ExitCode> {
    let file = config_path();
    let _lock = if matches!(&action, PathsAction::List | PathsAction::Migrate) {
        None
    } else {
        Some(config_lock(&file)?)
    };
    if matches!(action, PathsAction::Migrate) {
        return migrate(&file);
    }
    let mut config = Config::load(&file)?;
    match action {
        PathsAction::Migrate => unreachable!("handled before loading the configuration"),
        PathsAction::List => {
            for path in &config.paths {
                out(&format!("{path}\n"))?;
            }
            return Ok(ExitCode::SUCCESS);
        }
        PathsAction::Add { path, recursive } => {
            let text = path_text(&path)?;
            let (raw, recursive) = entry_argument(&text, recursive);
            let entry = if recursive {
                PathEntry {
                    path: PathBuf::from(canonical_directory(Path::new(raw))?),
                    recursive: true,
                }
            } else {
                PathEntry {
                    path: PathBuf::from(absolute_path(raw)?),
                    recursive: false,
                }
            };
            if PathEntry::parse(&entry.text()).as_ref() != Some(&entry) {
                bail!("an exact path must not normalize to the reserved recursive suffix /**");
            }
            if !config
                .paths
                .iter()
                .any(|existing| PathEntry::parse(existing).as_ref() == Some(&entry))
            {
                config.paths.push(entry.text());
            }
            config.save(&file)?;
            out(&format!("{}\n", entry.text()))?;
        }
        PathsAction::Remove { path, recursive } => {
            let text = path_text(&path)?;
            let (raw, recursive) = entry_argument(&text, recursive);
            // `add` stores a directory's canonical path, so match that form
            // when the directory still exists and fall back when it does not.
            let entry = if recursive {
                let canonical = match fs::canonicalize(raw) {
                    Ok(value) => value.to_string_lossy().into_owned(),
                    Err(_) => absolute_path(raw)?,
                };
                PathEntry {
                    path: PathBuf::from(canonical),
                    recursive: true,
                }
            } else {
                PathEntry {
                    path: PathBuf::from(absolute_path(raw)?),
                    recursive: false,
                }
            };
            let before = config.paths.len();
            config
                .paths
                .retain(|existing| PathEntry::parse(existing).as_ref() != Some(&entry));
            if config.paths.len() == before {
                bail!("{} is not a registered path", entry.text());
            }
            config.save(&file)?;
            out(&format!("{}\n", entry.text()))?;
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// Backs up a legacy configuration, then replaces it atomically.
fn migrate(file: &Path) -> anyhow::Result<ExitCode> {
    let _lock = config_lock(file)?;
    let Some(config) = Config::migrate(file)? else {
        out("nothing to migrate\n")?;
        return Ok(ExitCode::SUCCESS);
    };
    if file.exists() {
        let backup = file.with_file_name("config.toml.bak");
        let mut source = fs::File::open(file)?;
        let mut destination = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&backup)
            .with_context(|| {
                format!(
                    "cannot create {}; move an existing backup before migration",
                    backup.display()
                )
            })?;
        std::io::copy(&mut source, &mut destination)?;
        destination.sync_all()?;
        out(&format!("backed up {}\n", backup.display()))?;
    }
    config.save(file)?;
    out(&format!("wrote paths to {}\n", file.display()))?;
    Ok(ExitCode::SUCCESS)
}

fn limits(action: LimitsAction) -> anyhow::Result<ExitCode> {
    let file = config_path();
    let _lock = if matches!(&action, LimitsAction::Set { .. }) {
        Some(config_lock(&file)?)
    } else {
        None
    };
    let mut config = Config::load(&file)?;
    if let LimitsAction::Set {
        max_running_jobs,
        job_output_bytes,
    } = action
    {
        if let Some(value) = max_running_jobs {
            config.limits.max_running_jobs = value;
        }
        if let Some(value) = job_output_bytes {
            config.limits.job_output_bytes = value;
        }
        config.save(&file)?;
    }
    out(&format!(
        "max_running_jobs {}\njob_output_bytes {}\n",
        config.limits.max_running_jobs, config.limits.job_output_bytes
    ))?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use std::{sync::mpsc, thread, time::Duration};

    use super::config_lock;

    #[test]
    fn settings_commands_share_an_exclusive_lock() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        let first = config_lock(&config).unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (acquired_tx, acquired_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            started_tx.send(()).unwrap();
            let _second = config_lock(&config).unwrap();
            acquired_tx.send(()).unwrap();
        });

        started_rx.recv().unwrap();
        assert!(acquired_rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(first);
        acquired_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
    }
}
