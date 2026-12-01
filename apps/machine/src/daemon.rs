//! The long-lived daemon: one per OS account, serving gRPC on a socket in a
//! directory only that account can open. A `flock` on `daemon.lock` marks it
//! running, so `attach` tells a live socket from a stale one.

use std::{
    fs::{self, File, OpenOptions},
    future::Future,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context as _, bail};
use machine_core::{ConfigHandle, Context, ExecutionPathRegistry, config::config_file, paths};
use rustix::fs::{FlockOperation, flock};
use tokio::net::UnixListener;
use tokio_stream::wrappers::UnixListenerStream;

use crate::identity::Identity;

/// When this daemon process started, for the bootstrap service.
static STARTED_AT: std::sync::OnceLock<std::time::SystemTime> = std::sync::OnceLock::new();

pub fn started_at() -> std::time::SystemTime {
    *STARTED_AT.get_or_init(std::time::SystemTime::now)
}

/// `sun_path` holds 108 bytes including the terminating zero.
const MAX_SOCKET_PATH: usize = 107;

// Leave time for attach's ten-second stop wait to observe lock release.
const RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

pub fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("daemon.sock")
}

pub fn lock_path(state_dir: &Path) -> PathBuf {
    state_dir.join("daemon.lock")
}

/// Creates the state directory with mode 0700.
pub fn prepare_state_dir(state_dir: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(state_dir)
        .with_context(|| format!("cannot create {}", state_dir.display()))?;
    fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Takes the daemon lock without waiting, or returns `None` when another
/// daemon holds it. The holder's pid is written into the file.
pub fn try_lock(state_dir: &Path) -> anyhow::Result<Option<File>> {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path(state_dir))?;
    if flock(&file, FlockOperation::NonBlockingLockExclusive).is_err() {
        return Ok(None);
    }
    file.set_len(0)?;
    file.write_all(format!("{}\n", std::process::id()).as_bytes())?;
    Ok(Some(file))
}

pub fn run() -> ExitCode {
    let _ = started_at();
    // Detach from the attaching session so its hangup does not end the daemon.
    let _ = rustix::process::setsid();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("LLAME_MACHINE_LOG")
                .unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    if serve().is_ok() {
        ExitCode::SUCCESS
    } else {
        tracing::error!("daemon stopped after an error");
        ExitCode::from(1)
    }
}

fn serve() -> anyhow::Result<()> {
    let state_dir = paths::state_dir();
    prepare_state_dir(&state_dir)?;
    let socket = socket_path(&state_dir);
    if socket.as_os_str().len() > MAX_SOCKET_PATH {
        bail!("daemon socket path is longer than {MAX_SOCKET_PATH} bytes");
    }
    let server_state_dir = state_dir.clone();
    let server_socket = socket;
    run_locked(&state_dir, move || async move {
        let identity = Identity::load()?;
        let config_dir = paths::config_dir();
        let config = ConfigHandle::open(config_file(&config_dir))?;
        let context = Context {
            config: Arc::new(config),
            execution_paths: Arc::new(ExecutionPathRegistry::new()),
            state_dir: server_state_dir,
            config_dir,
        };
        let _ = fs::remove_file(&server_socket);
        let listener = UnixListener::bind(&server_socket)
            .with_context(|| format!("cannot bind {}", server_socket.display()))?;
        fs::set_permissions(&server_socket, fs::Permissions::from_mode(0o600))?;
        tracing::info!(build = %identity.build_id, "daemon listening");
        let routes = crate::services::routes(&context, identity).await?;
        let server = tonic::transport::Server::builder()
            .http2_keepalive_interval(Some(Duration::from_secs(15)))
            .http2_keepalive_timeout(Some(Duration::from_secs(45)))
            .add_routes(routes)
            .serve_with_incoming(UnixListenerStream::new(listener));
        tokio::pin!(server);
        tokio::select! {
            result = &mut server => result?,
            () = shutdown_signal() => {},
        }
        let _ = fs::remove_file(&server_socket);
        tracing::info!("daemon stopped");
        anyhow::Ok(())
    })
}

fn run_locked<F, Fut>(state_dir: &Path, operation: F) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<()>>,
{
    let Some(lock) = try_lock(state_dir)? else {
        bail!("another daemon already runs for {}", state_dir.display());
    };
    let runtime = tokio::runtime::Runtime::new()?;
    let result = runtime.block_on(operation());
    runtime.shutdown_timeout(RUNTIME_SHUTDOWN_TIMEOUT);
    drop(lock);
    result
}

async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut int)) = (
        signal(SignalKind::terminate()),
        signal(SignalKind::interrupt()),
    ) else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = term.recv() => {},
        _ = int.recv() => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Instant};

    #[test]
    fn shutdown_keeps_daemon_lock_until_bounded_runtime_shutdown() {
        assert_shutdown_lock_lifecycle(Duration::ZERO);
    }

    #[test]
    fn completed_shutdown_does_not_report_premature_lock_release() {
        assert_shutdown_lock_lifecycle(Duration::from_secs(6));
    }

    fn assert_shutdown_lock_lifecycle(observer_delay: Duration) {
        let directory = tempfile::tempdir().unwrap();
        let state_dir = directory.path().to_owned();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (finished_tx, finished_rx) = mpsc::channel();
        let started = Instant::now();
        let runner = std::thread::spawn(move || {
            run_locked(&state_dir, move || async move {
                tokio::task::spawn_blocking(move || {
                    started_tx.send(()).unwrap();
                    let _ = release_rx.recv_timeout(Duration::from_secs(12));
                    let _ = finished_tx.send(());
                });
                Err(anyhow::anyhow!("server stopped"))
            })
        });
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let mut released_early = false;
        while !runner.is_finished() {
            std::thread::sleep(observer_delay);
            if try_lock(directory.path()).unwrap().is_some() {
                released_early = started.elapsed() < RUNTIME_SHUTDOWN_TIMEOUT;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let result = runner.join().unwrap();
        let elapsed = started.elapsed();
        let _ = release_tx.send(());
        finished_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        assert!(!released_early);
        assert!(elapsed >= RUNTIME_SHUTDOWN_TIMEOUT);
        assert!(
            elapsed < Duration::from_secs(10),
            "shutdown took {elapsed:?}"
        );
        assert!(try_lock(directory.path()).unwrap().is_some());
        assert_eq!(result.unwrap_err().to_string(), "server stopped");
    }
}
