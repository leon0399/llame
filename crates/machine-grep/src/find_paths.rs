//! Name-only consumer of the daemon's ordered walker.

use std::{
    ffi::{OsStr, OsString},
    os::unix::ffi::OsStrExt,
    path::{Component, Path},
    sync::Arc,
    time::{Duration, Instant},
};

use machine_core::{Context, PathKind, refusal};
use machine_protocol::v1::{
    EntryKind, FindPathsRequest, FindPathsResponse, PathMatch, PathWalkEnd, PathWalkStop,
    find_paths_response::Event,
};
use regex::Regex;
use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, Dir, FileType, Mode, OFlags},
    io::Errno,
};
use tokio::sync::mpsc::{self, Sender};
use tonic::{Request, Status};

use super::{CHANNEL_CAPACITY, Entry, MAX_PATTERN_BYTES, Walker, parse_deadline};
use crate::walk_policy::{
    IgnoreRules, add_open_ignore_files, collect_open_ignores, ignored, is_fixed, is_ignore_file,
    registered_root,
};

pub type FindPathsStream =
    tokio_stream::wrappers::ReceiverStream<Result<FindPathsResponse, Status>>;
const MAX_ENTRIES: u32 = 50_000;
const MAX_WALK_TIME: Duration = Duration::from_secs(5);
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW);

pub fn find_paths(
    context: &Context,
    request: Request<FindPathsRequest>,
) -> Result<FindPathsStream, Status> {
    let grpc_timeout = request
        .metadata()
        .get("grpc-timeout")
        .map(|value| {
            value
                .to_str()
                .map_err(|_| refusal::invalid_argument("invalid grpc-timeout"))
        })
        .transpose()?;
    let ceiling = Instant::now() + MAX_WALK_TIME;
    let deadline = parse_deadline(grpc_timeout)?.map_or(ceiling, |granted| granted.min(ceiling));
    let request = request.into_inner();
    let pattern = compile_pattern(&request.pattern)?;
    let guard = context.guard();
    let (sender, receiver) = mpsc::channel(CHANNEL_CAPACITY + 1);
    // Reserve the terminal slot before the producer can fill the match queue.
    let terminal_slot = sender
        .clone()
        .try_reserve_owned()
        .map_err(|_| Status::internal("Could not reserve the path walk outcome."))?;
    let runtime = tokio::runtime::Handle::current();
    let _worker = tokio::task::spawn_blocking(move || {
        let mut call = PathWalk {
            pattern,
            sender,
            runtime,
            deadline,
            entries: 0,
            budget: request.entry_budget.min(MAX_ENTRIES),
        };
        let outcome = call.run(&guard, &request.path);
        let terminal = outcome.map(|stop| FindPathsResponse {
            event: Some(Event::End(PathWalkEnd {
                stop: stop as i32,
                entries_examined: call.entries,
            })),
        });
        drop(terminal_slot.send(terminal));
    });
    Ok(FindPathsStream::new(receiver))
}

struct PathWalk {
    pattern: Regex,
    sender: Sender<Result<FindPathsResponse, Status>>,
    deadline: Instant,
    runtime: tokio::runtime::Handle,
    entries: u32,
    budget: u32,
}

impl PathWalk {
    fn run(&mut self, guard: &machine_core::RootGuard, path: &str) -> Result<PathWalkStop, Status> {
        let scope = guard.resolve(path)?;
        if scope.kind != PathKind::Directory || scope.is_link || scope.path != scope.canonical {
            return Err(refusal::path_not_registered());
        }
        let root = registered_root(guard.roots(), &scope.path);
        let mut walker = Walker {
            root: scope.path.clone(),
            pending: Vec::new(),
        };
        let directory = open_absolute(&scope.path).map_err(|_| refusal::path_not_registered())?;
        let Ok(mut rules) = collect_open_ignores(&scope.path, root, open_absolute) else {
            return Ok(PathWalkStop::Io);
        };
        Ok(self
            .walk(&mut walker, root, directory, &mut rules)
            .unwrap_or_else(|stop| stop))
    }

    fn walk(
        &mut self,
        walker: &mut Walker,
        root: &Path,
        directory: OwnedFd,
        rules: &mut IgnoreRules,
    ) -> Result<PathWalkStop, PathWalkStop> {
        let mut repositories = Vec::new();
        let scope = walker.root.clone();
        self.push_children(walker, directory, &scope)?;
        while let Some(item) = walker.next() {
            self.check_active()?;
            let entry = item.map_err(|_| PathWalkStop::Io)?;
            while repositories
                .last()
                .is_some_and(|(path, _)| !entry.path.starts_with(path))
            {
                if let Some((_, inherited)) = repositories.pop() {
                    *rules = inherited;
                }
            }
            if entry.is_dir {
                let fd = match open_child(&entry) {
                    Ok(fd) => fd,
                    Err(_) if ignored(&entry.path, true, rules) => continue,
                    Err(stop) => return Err(stop),
                };
                let repository = fs::statat(&fd, ".git", AtFlags::SYMLINK_NOFOLLOW).is_ok();
                if repository {
                    let nested = collect_open_ignores(&entry.path, root, open_absolute)
                        .map_err(|_| PathWalkStop::Io)?;
                    repositories.push((entry.path.clone(), std::mem::replace(rules, nested)));
                }
                if !ignored(&entry.path, true, rules) {
                    self.emit_match(&entry, EntryKind::Directory)?;
                    if !repository {
                        add_open_ignore_files(&entry.path, &fd, rules)
                            .map_err(|_| PathWalkStop::Io)?;
                    }
                    self.push_children(walker, fd, &entry.path)?;
                }
            } else if !is_ignore_file(&entry.rel) && !ignored(&entry.path, false, rules) {
                self.emit_match(&entry, EntryKind::File)?;
            }
        }
        self.check_active()?;
        Ok(PathWalkStop::Complete)
    }

    fn check_active(&self) -> Result<(), PathWalkStop> {
        if self.sender.is_closed() || Instant::now() >= self.deadline {
            return Err(PathWalkStop::Deadline);
        }
        Ok(())
    }

    fn charge_entry(&mut self) -> Result<(), PathWalkStop> {
        self.check_active()?;
        if self.entries == self.budget {
            return Err(PathWalkStop::EntryBound);
        }
        self.entries += 1;
        Ok(())
    }

    fn push_children(
        &mut self,
        walker: &mut Walker,
        directory: OwnedFd,
        path: &Path,
    ) -> Result<(), PathWalkStop> {
        let directory = Arc::new(directory);
        let mut entries = Vec::new();
        let reader = Dir::read_from(&directory).map_err(|_| PathWalkStop::Io)?;
        for item in reader {
            let item = item.map_err(|_| PathWalkStop::Io)?;
            let name = OsStr::from_bytes(item.file_name().to_bytes());
            if name == "." || name == ".." {
                continue;
            }
            self.charge_entry()?;
            let child = path.join(name);
            if is_fixed(&child) || name.to_str().is_none() {
                continue;
            }
            let kind = entry_kind(&directory, name, item.file_type())?;
            if !matches!(kind, FileType::Directory | FileType::RegularFile) {
                continue;
            }
            let Some(rel) = child.strip_prefix(&walker.root).ok().and_then(Path::to_str) else {
                continue;
            };
            entries.push((
                OsString::from(name),
                Ok(Entry {
                    rel: rel.to_owned(),
                    path: child,
                    is_dir: kind == FileType::Directory,
                    is_link: false,
                    parent: Some(Arc::clone(&directory)),
                }),
            ));
        }
        walker.push_sorted(entries);
        Ok(())
    }

    fn emit_match(&self, entry: &Entry, kind: EntryKind) -> Result<(), PathWalkStop> {
        if !self.pattern.is_match(&entry.rel) {
            return Ok(());
        }
        let response = FindPathsResponse {
            event: Some(Event::Match(PathMatch {
                components: entry.rel.split('/').map(str::to_owned).collect(),
                kind: kind as i32,
            })),
        };
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        match self.runtime.block_on(async {
            tokio::time::timeout(remaining, self.sender.send(Ok(response))).await
        }) {
            Ok(Ok(())) => Ok(()),
            _ => Err(PathWalkStop::Deadline),
        }
    }
}

fn open_child(entry: &Entry) -> Result<OwnedFd, PathWalkStop> {
    let parent = entry.parent.as_ref().ok_or(PathWalkStop::Io)?;
    let name = entry.path.file_name().ok_or(PathWalkStop::Io)?;
    fs::openat(parent, name, DIRECTORY, Mode::empty()).map_err(|_| PathWalkStop::Io)
}

fn open_absolute(path: &Path) -> rustix::io::Result<OwnedFd> {
    let mut directory = fs::open("/", DIRECTORY, Mode::empty())?;
    for component in path.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                directory = fs::openat(&directory, name, DIRECTORY, Mode::empty())?;
            }
            Component::Prefix(_) | Component::CurDir | Component::ParentDir => {
                return Err(Errno::INVAL);
            }
        }
    }
    Ok(directory)
}

fn entry_kind(directory: &OwnedFd, name: &OsStr, kind: FileType) -> Result<FileType, PathWalkStop> {
    if kind == FileType::Unknown {
        fs::statat(directory, name, AtFlags::SYMLINK_NOFOLLOW)
            .map(|stat| FileType::from_raw_mode(stat.st_mode))
            .map_err(|_| PathWalkStop::Io)
    } else {
        Ok(kind)
    }
}

fn invalid_pattern() -> Status {
    refusal::invalid_argument("Invalid relative glob pattern.")
}

fn compile_pattern(pattern: &str) -> Result<Regex, Status> {
    if pattern.is_empty() || pattern.len() > MAX_PATTERN_BYTES {
        return Err(invalid_pattern());
    }
    let mut source = String::from(r"\A");
    let mut segments: Vec<_> = pattern.split('/').collect();
    segments.dedup_by(|left, right| *left == "**" && *right == "**");
    for (index, segment) in segments.iter().enumerate() {
        if *segment == "**" {
            source.push_str(match (index == 0, index + 1 == segments.len()) {
                (true, true) => "(?s:.*)",
                (true, false) => "(?:[^/]+/)*",
                (false, _) => "(?:/[^/]+)*",
            });
        } else {
            if index != 0 && !(index == 1 && segments[0] == "**") {
                source.push('/');
            }
            compile_segment(segment, &mut source)?;
        }
    }
    source.push_str(r"\z");
    Regex::new(&source).map_err(|_| invalid_pattern())
}

fn compile_segment(segment: &str, source: &mut String) -> Result<(), Status> {
    if matches!(segment, "" | "." | "..") {
        return Err(invalid_pattern());
    }
    let mut chars = segment.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '*' => source.push_str("[^/]*"),
            '?' => source.push_str("[^/]"),
            '[' | ']' | '{' | '}' | '\0' => return Err(invalid_pattern()),
            '%' => {
                let high = chars
                    .next()
                    .and_then(|ch| ch.to_digit(16))
                    .ok_or_else(invalid_pattern)?;
                let low = chars
                    .next()
                    .and_then(|ch| ch.to_digit(16))
                    .ok_or_else(invalid_pattern)?;
                let literal = char::from((high * 16 + low) as u8);
                if !matches!(literal, '*' | '?' | '[' | ']' | '{' | '}' | '%') {
                    return Err(invalid_pattern());
                }
                source.push_str(&regex::escape(&literal.to_string()));
            }
            literal => source.push_str(&regex::escape(&literal.to_string())),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refuses_a_link_substituted_after_enumeration() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let victim = root.join("victim");
        std::fs::create_dir(&victim).unwrap();
        let (sender, _receiver) = mpsc::channel(1);
        let mut call = PathWalk {
            pattern: compile_pattern("**").unwrap(),
            sender,
            runtime: tokio::runtime::Handle::current(),
            deadline: Instant::now() + MAX_WALK_TIME,
            entries: 0,
            budget: 10,
        };
        let mut walker = Walker {
            root: root.to_owned(),
            pending: Vec::new(),
        };
        call.push_children(&mut walker, open_absolute(root).unwrap(), root)
            .unwrap();
        let named = walker
            .next()
            .unwrap()
            .unwrap_or_else(|_| panic!("expected a directory"));
        std::fs::remove_dir(&victim).unwrap();
        std::os::unix::fs::symlink(root, &victim).unwrap();
        assert_eq!(open_child(&named).unwrap_err(), PathWalkStop::Io);
    }

    #[tokio::test]
    async fn full_match_queue_keeps_the_terminal_outcome() {
        use tokio_stream::StreamExt;

        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let dir = root.join("tree");
        std::fs::create_dir(&dir).unwrap();
        for index in 0..32 {
            std::fs::write(dir.join(index.to_string()), []).unwrap();
        }
        let file = root.join("config.toml");
        machine_core::Config {
            paths: vec![format!("{}/**", dir.display())],
            ..Default::default()
        }
        .save(&file)
        .unwrap();
        let context = Context {
            config: Arc::new(machine_core::ConfigHandle::open(file).unwrap()),
            state_dir: root.to_owned(),
            config_dir: root.to_owned(),
        };
        let mut request = Request::new(FindPathsRequest {
            path: dir.to_str().unwrap().to_owned(),
            pattern: "**".to_owned(),
            entry_budget: 32,
        });
        request.set_timeout(Duration::from_secs(1));
        let mut stream = find_paths(&context, request).unwrap();
        tokio::time::sleep(Duration::from_millis(1200)).await;
        for _ in 0..CHANNEL_CAPACITY {
            assert!(matches!(
                stream.next().await.unwrap().unwrap().event,
                Some(Event::Match(_))
            ));
        }
        let outcome = stream.next().await.unwrap().unwrap().event;
        assert!(
            matches!(outcome, Some(Event::End(end)) if end.stop() == PathWalkStop::Deadline && end.entries_examined == 32)
        );
        assert!(stream.next().await.is_none());
    }

    #[tokio::test]
    async fn a_closed_receiver_does_not_consume_more_entries() {
        let (sender, receiver) = mpsc::channel(1);
        let mut call = PathWalk {
            pattern: compile_pattern("**").unwrap(),
            sender,
            runtime: tokio::runtime::Handle::current(),
            deadline: Instant::now() + MAX_WALK_TIME,
            entries: 0,
            budget: 10,
        };
        assert!(call.charge_entry().is_ok());
        drop(receiver);
        assert_eq!(call.charge_entry(), Err(PathWalkStop::Deadline));
        assert_eq!(call.entries, 1);
    }
}
