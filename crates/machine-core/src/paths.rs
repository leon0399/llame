//! Where the daemon keeps its configuration and its state, and the two address
//! scopes one `paths` entry can name.

use std::{
    env,
    path::{Path, PathBuf},
};

use crate::guard::normalize;

/// The Machine instruction file beside `config.toml`.
pub const INSTRUCTION_FILE_NAME: &str = "LLAME.md";

/// One registered address. A recursive entry admits its directory and every
/// descendant; an exact entry admits only its own path, whatever its kind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathEntry {
    /// The absolute address and, for a recursive entry, the directory root.
    pub path: PathBuf,
    pub recursive: bool,
}

impl PathEntry {
    /// Parses one configuration entry. A terminal `/**` is removed before
    /// normalization, so `/**` alone covers `/`. No other glob syntax exists.
    pub fn parse(text: &str) -> Option<Self> {
        let (raw, recursive) = match text.strip_suffix("/**") {
            Some("") => ("/", true),
            Some(prefix) => (prefix, true),
            None => (text, false),
        };
        if !raw.starts_with('/') || raw.contains('\0') {
            return None;
        }
        let path = normalize(Path::new(raw));
        if !recursive && path.to_string_lossy().ends_with("/**") {
            return None;
        }
        Some(Self { path, recursive })
    }

    /// The configuration spelling of this entry.
    pub fn text(&self) -> String {
        let path = self.path.to_string_lossy();
        if !self.recursive {
            return path.into_owned();
        }
        if self.path == Path::new("/") {
            "/**".to_owned()
        } else {
            format!("{path}/**")
        }
    }
}

/// The Machine instruction file beside `config.toml`: `LLAME.md` in the
/// selected configuration directory.
///
/// A relative override becomes absolute against the working directory, because
/// every Machine address is absolute.
pub fn instruction_file(config_dir: &Path) -> PathBuf {
    let dir = if config_dir.is_absolute() {
        config_dir.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(config_dir)
    };
    let dir = std::fs::canonicalize(&dir).unwrap_or(dir);
    normalize(&dir.join(INSTRUCTION_FILE_NAME))
}

fn home() -> PathBuf {
    env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from)
}

fn non_empty(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// `LLAME_MACHINE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/llame-machine`, then
/// `~/.config/llame-machine`. Holds `config.toml` and `instance.json`.
pub fn config_dir() -> PathBuf {
    non_empty("LLAME_MACHINE_CONFIG_DIR")
        .or_else(|| non_empty("XDG_CONFIG_HOME").map(|dir| dir.join("llame-machine")))
        .unwrap_or_else(|| home().join(".config").join("llame-machine"))
}

/// `LLAME_MACHINE_STATE_DIR`, then `$XDG_STATE_HOME/llame-machine`, then the home default.
///
/// Relative XDG values are ignored. A relative machine override is made absolute against cwd.
/// Holds the socket, the lock, and `jobs/`.
pub fn state_dir() -> PathBuf {
    let home = home();
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    state_dir_from(
        non_empty("LLAME_MACHINE_STATE_DIR"),
        non_empty("XDG_STATE_HOME"),
        &home,
        &cwd,
    )
}

fn state_dir_from(
    machine_state: Option<PathBuf>,
    xdg_state_home: Option<PathBuf>,
    home: &std::path::Path,
    cwd: &std::path::Path,
) -> PathBuf {
    if let Some(state) = machine_state {
        return if state.is_absolute() {
            state
        } else {
            cwd.join(state)
        };
    }

    if let Some(xdg) = xdg_state_home.filter(|dir| dir.is_absolute()) {
        return xdg.join("llame-machine");
    }

    home.join(".local").join("state").join("llame-machine")
}

#[cfg(test)]
mod tests {
    use super::state_dir_from;
    use std::path::PathBuf;

    #[test]
    fn instruction_file_resolves_directory_links_before_parent_components() {
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().join("real");
        std::fs::create_dir_all(real.join("child")).unwrap();
        let link = temp.path().join("link");
        std::os::unix::fs::symlink(real.join("child"), &link).unwrap();
        assert_eq!(
            super::instruction_file(&link.join("..")),
            real.canonicalize().unwrap().join("LLAME.md")
        );
    }

    #[test]
    fn exact_entries_cannot_normalize_to_recursive_serialization() {
        for text in ["/srv/**/", "/srv/**/.", "/srv/**/child/.."] {
            assert!(super::PathEntry::parse(text).is_none(), "{text}");
        }
        let recursive = super::PathEntry::parse("/srv/**/**").unwrap();
        assert_eq!(recursive.path, PathBuf::from("/srv/**"));
        assert!(recursive.recursive);
        assert_eq!(recursive.text(), "/srv/**/**");
    }

    #[test]
    fn relative_machine_state_override_is_made_absolute() {
        assert_eq!(
            state_dir_from(
                Some(PathBuf::from("machine-state")),
                None,
                &PathBuf::from("/home/user"),
                &PathBuf::from("/work/project"),
            ),
            PathBuf::from("/work/project/machine-state")
        );
    }

    #[test]
    fn relative_xdg_state_home_is_ignored() {
        assert_eq!(
            state_dir_from(
                None,
                Some(PathBuf::from("relative-state")),
                &PathBuf::from("/home/user"),
                &PathBuf::from("/work/project"),
            ),
            PathBuf::from("/home/user/.local/state/llame-machine")
        );
    }
}
