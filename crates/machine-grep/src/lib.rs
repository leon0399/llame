//! Content search for `FileService.SearchFiles`.

use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use machine_core::{Context, PathKind, refusal};
use machine_protocol::v1::{
    FileFailure, FileFailureReason, Line, Match, SearchEnd, SearchFilesRequest,
    SearchFilesResponse, SearchPosition, SearchStop, SkipReason, Skipped,
    search_files_response::Event,
};
use regex::{Regex, RegexBuilder};
use tonic::{Request, Status};
use walk_policy::{
    add_ignore_files, collect_ignores, ignored, is_fixed, is_ignore_file, registered_root,
};

mod find_paths;
pub use find_paths::{FindPathsStream, find_paths};
pub mod walk_policy;

pub type SearchStream = tokio_stream::wrappers::ReceiverStream<Result<SearchFilesResponse, Status>>;

const MAX_PATTERNS: usize = 8;
const MAX_PATTERN_BYTES: usize = 512;
const CHANNEL_CAPACITY: usize = 16;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
struct Entry {
    rel: String,
    path: PathBuf,
    is_dir: bool,
    is_link: bool,
    parent: Option<std::sync::Arc<rustix::fd::OwnedFd>>,
}

#[allow(clippy::too_many_lines, clippy::unused_async)]
pub async fn search(
    context: &Context,
    request: Request<SearchFilesRequest>,
) -> Result<SearchStream, Status> {
    let timeout = request
        .metadata()
        .get("grpc-timeout")
        .map(|value| {
            value
                .to_str()
                .map_err(|_| refusal::invalid_argument("invalid grpc-timeout"))
        })
        .transpose()?;
    let deadline = parse_deadline(timeout)?;
    let request = request.into_inner();
    let guard = context.guard();
    let guarded = guard.resolve(&request.path)?;
    let invalid_scope =
        guarded.is_link || (!request.glob.is_empty() && guarded.kind != PathKind::Directory);
    if guarded.kind == PathKind::Missing || guarded.kind == PathKind::Other || invalid_scope {
        let reason = if guarded.kind == PathKind::Missing || invalid_scope {
            FileFailureReason::NotFound
        } else {
            FileFailureReason::WrongKind
        };
        let (sender, receiver) = tokio::sync::mpsc::channel(1);
        let _ = sender.try_send(Ok(SearchFilesResponse {
            event: Some(Event::Failure(FileFailure {
                reason: reason as i32,
                message: "The search path is missing or has the wrong kind.".to_owned(),
                details: None,
            })),
        }));
        return Ok(tokio_stream::wrappers::ReceiverStream::new(receiver));
    }
    if request.patterns.is_empty() || request.patterns.len() > MAX_PATTERNS {
        return Err(refusal::invalid_argument(
            "patterns must contain 1 to 8 entries",
        ));
    }
    if request
        .patterns
        .iter()
        .any(|pattern| pattern.len() > MAX_PATTERN_BYTES)
    {
        return Err(refusal::invalid_argument(
            "patterns must not exceed 512 bytes",
        ));
    }
    if request.glob.contains(['{', '}', '[', ']']) {
        return Err(refusal::invalid_argument(
            "glob braces and character classes are unsupported",
        ));
    }
    let glob = compile_glob(&request.glob)?;
    let mut patterns = Vec::with_capacity(request.patterns.len());
    for pattern in &request.patterns {
        let source = if request.literal {
            regex::escape(pattern)
        } else {
            pattern.clone()
        };
        patterns.push(
            RegexBuilder::new(&source)
                .case_insensitive(request.ignore_case)
                .build()
                .map_err(|error| refusal::invalid_argument(format!("invalid pattern: {error}")))?,
        );
    }
    let after = request.after.clone();
    let path = guarded.path.clone();
    let guarded_before = guarded.clone();
    let bounds = request.bounds;
    let respect_ignore_files = request.respect_ignore_files;
    let context_lines = request.context_lines as usize;
    let (sender, receiver) = tokio::sync::mpsc::channel(CHANNEL_CAPACITY);
    tokio::task::spawn_blocking(move || {
        run_search(
            &guard,
            &guarded_before,
            &path,
            guarded.kind,
            &patterns,
            glob.as_ref(),
            context_lines,
            respect_ignore_files,
            after.as_ref(),
            bounds,
            deadline,
            &sender,
        );
    });
    Ok(tokio_stream::wrappers::ReceiverStream::new(receiver))
}

fn truncate_to_complete_lines(content: &mut Vec<u8>) {
    let complete_len = content
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |newline| newline + 1);
    content.truncate(complete_len);
}

#[derive(Default)]
struct LineLength {
    bytes: usize,
    trailing_cr: bool,
}

impl LineLength {
    fn exceeds_bound(&mut self, chunk: &[u8]) -> bool {
        for part in chunk.split_inclusive(|byte| *byte == b'\n') {
            let line_end = part.strip_suffix(b"\n");
            let text = line_end.unwrap_or(part);
            self.bytes += text.len();
            if let Some(last) = text.last() {
                self.trailing_cr = *last == b'\r';
            }
            // The CR of a CRLF delimiter does not count as text. If the
            // chunk ends with CR, the next chunk may supply its LF.
            if self.bytes > MAX_LINE_BYTES + usize::from(self.trailing_cr) {
                return true;
            }
            if line_end.is_some() {
                *self = Self::default();
            }
        }
        false
    }
}

fn seek_after_lines(
    file: &mut fs::File,
    lines: usize,
    deadline: Option<Instant>,
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
) -> std::io::Result<CursorSeek> {
    let mut reader = BufReader::new(file);
    let mut remaining = lines;
    while remaining > 0 {
        if sender.is_closed() {
            return Ok(CursorSeek::Closed);
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Ok(CursorSeek::Deadline);
        }
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            break;
        }
        let mut consumed = 0;
        let mut found = false;
        for byte in buffer {
            consumed += 1;
            if *byte == b'\n' {
                remaining -= 1;
                if remaining == 0 {
                    found = true;
                    break;
                }
            }
        }
        reader.consume(consumed);
        if found {
            break;
        }
    }
    Ok(CursorSeek::Position(reader.stream_position()?))
}

fn seek_line_start(
    file: &mut fs::File,
    offset: u64,
    deadline: Option<Instant>,
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
) -> std::io::Result<CursorSeek> {
    const CHUNK: u64 = 65_536;
    let mut end = offset;
    let mut buffer = vec![0; CHUNK as usize];
    while end > 0 {
        if sender.is_closed() {
            return Ok(CursorSeek::Closed);
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Ok(CursorSeek::Deadline);
        }
        let start = end.saturating_sub(CHUNK);
        file.seek(SeekFrom::Start(start))?;
        let length = (end - start) as usize;
        file.read_exact(&mut buffer[..length])?;
        if let Some(newline) = buffer[..length].iter().rposition(|byte| *byte == b'\n') {
            return Ok(CursorSeek::Position(start + newline as u64 + 1));
        }
        end = start;
    }
    Ok(CursorSeek::Position(0))
}

fn seek_context_start(
    file: &mut fs::File,
    line_start: u64,
    context_lines: usize,
    deadline: Option<Instant>,
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
) -> std::io::Result<CursorSeek> {
    const CHUNK: u64 = 65_536;
    if context_lines == 0 || line_start == 0 {
        return Ok(CursorSeek::Position(line_start));
    }
    let mut end = line_start;
    let mut remaining = context_lines.saturating_add(1);
    let mut buffer = vec![0; CHUNK as usize];
    while end > 0 {
        if sender.is_closed() {
            return Ok(CursorSeek::Closed);
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Ok(CursorSeek::Deadline);
        }
        let start = end.saturating_sub(CHUNK);
        file.seek(SeekFrom::Start(start))?;
        let length = (end - start) as usize;
        file.read_exact(&mut buffer[..length])?;
        if let Some(newline) = buffer[..length].iter().rposition(|byte| *byte == b'\n') {
            remaining = remaining.saturating_sub(1);
            if remaining == 0 {
                return Ok(CursorSeek::Position(start + newline as u64 + 1));
            }
            end = start + newline as u64;
        } else {
            end = start;
        }
    }
    Ok(CursorSeek::Position(0))
}

enum CursorSeek {
    Position(u64),
    Deadline,
    Closed,
}

fn compare_positions(left: &SearchPosition, right: &SearchPosition) -> std::cmp::Ordering {
    compare_rel(&left.path, &right.path)
        .then_with(|| left.line.cmp(&right.line))
        .then_with(|| left.byte_offset.cmp(&right.byte_offset))
}

fn stopped_position(
    last_match: Option<SearchPosition>,
    after: Option<&SearchPosition>,
    fallback: SearchPosition,
) -> SearchPosition {
    if fallback.byte_offset.is_some() {
        return fallback;
    }
    if let Some(last_match) = last_match {
        return last_match;
    }
    if after.is_some_and(|after| compare_positions(after, &fallback).is_gt()) {
        after.cloned().unwrap_or(fallback)
    } else {
        fallback
    }
}

struct LineScan {
    matches: u64,
    last_match: Option<SearchPosition>,
    stop: Option<(SearchStop, SearchPosition)>,
    deferred_file: bool,
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn scan_file(
    path: &str,
    text: &str,
    line_base: usize,
    start: usize,
    context_lines: usize,
    patterns: &[Regex],
    match_limit: u64,
    mut matches: u64,
    mut last_match: Option<SearchPosition>,
    after: Option<&SearchPosition>,
    deadline: Option<Instant>,
    byte_stopped: bool,
    deadline_stopped: bool,
    searched_offset: u64,
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
) -> Option<LineScan> {
    let lines: Vec<&str> = text.lines().collect();
    for (index, line) in lines.iter().enumerate().skip(start) {
        if sender.is_closed() {
            return None;
        }
        if !deadline_stopped && deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            let position = stopped_position(
                last_match.take(),
                after,
                SearchPosition {
                    path: path.to_owned(),
                    line: (line_base + index) as u32,
                    byte_offset: None,
                },
            );
            return Some(LineScan {
                matches,
                last_match: None,
                stop: Some((SearchStop::Deadline, position)),
                deferred_file: false,
            });
        }
        let ranges = matching_spans(line, patterns);
        if ranges.is_empty() {
            continue;
        }
        if matches >= match_limit {
            let deferred_file = last_match
                .as_ref()
                .is_none_or(|position| position.path != path);
            let position = stopped_position(
                last_match.take(),
                after,
                SearchPosition {
                    path: path.to_owned(),
                    line: (line_base + index) as u32,
                    byte_offset: None,
                },
            );
            return Some(LineScan {
                matches,
                last_match: None,
                stop: Some((SearchStop::Matches, position)),
                deferred_file,
            });
        }
        let first = index.saturating_sub(context_lines);
        let last = (index + context_lines).min(lines.len().saturating_sub(1));
        let match_lines = (first..=last)
            .map(|line_index| Line {
                number: (line_base + line_index + 1) as u32,
                text: lines[line_index].to_owned(),
                spans: if line_index == index {
                    ranges
                        .iter()
                        .map(|(start, end)| machine_protocol::v1::Span {
                            start: *start as u32,
                            end: *end as u32,
                        })
                        .collect()
                } else {
                    Vec::new()
                },
            })
            .collect();
        if !emit(
            sender,
            SearchFilesResponse {
                event: Some(Event::Match(Match {
                    path: path.to_owned(),
                    line: (line_base + index + 1) as u32,
                    lines: match_lines,
                })),
            },
        ) {
            return None;
        }
        last_match = Some(SearchPosition {
            path: path.to_owned(),
            line: (line_base + index + 1) as u32,
            byte_offset: None,
        });
        matches += 1;
    }
    let stop = if deadline_stopped {
        Some((
            SearchStop::Deadline,
            stopped_position(
                last_match.take(),
                after,
                SearchPosition {
                    path: path.to_owned(),
                    line: (line_base + lines.len().max(start)) as u32,
                    byte_offset: Some(searched_offset),
                },
            ),
        ))
    } else if byte_stopped {
        Some((
            SearchStop::Bytes,
            stopped_position(
                last_match.take(),
                after,
                SearchPosition {
                    path: path.to_owned(),
                    line: (line_base + lines.len().max(start)) as u32,
                    byte_offset: Some(searched_offset),
                },
            ),
        ))
    } else {
        None
    };
    Some(LineScan {
        matches,
        last_match,
        stop,
        deferred_file: false,
    })
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn run_search(
    guard: &machine_core::RootGuard,
    guarded_before: &machine_core::GuardedPath,
    root: &Path,
    kind: PathKind,
    patterns: &[Regex],
    glob: Option<&Regex>,
    context_lines: usize,
    respect_ignore_files: bool,
    after: Option<&SearchPosition>,
    bounds: Option<machine_protocol::v1::SearchBounds>,
    deadline: Option<Instant>,
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
) {
    let mut ignore_rules = Vec::new();
    if respect_ignore_files && kind == PathKind::Directory {
        collect_ignores(
            root,
            registered_root(guard.roots(), root),
            &mut ignore_rules,
        );
    }
    let mut repository_ignores = Vec::new();
    let mut walker = if kind == PathKind::File {
        Walker::file(root.to_path_buf())
    } else {
        match Walker::directory(root, root) {
            Ok(walker) => walker,
            Err(error) => {
                report_walk_error(sender, error, after);
                return;
            }
        }
    };
    let bounds = bounds.unwrap_or_default();
    let file_limit = u64::from(bounds.files.unwrap_or(u32::MAX));
    let byte_limit = bounds.bytes.unwrap_or(u64::MAX);
    let file_bytes_limit = bounds.file_bytes.unwrap_or(u64::MAX);
    let match_limit = u64::from(bounds.matches.unwrap_or(u32::MAX));
    let (mut files, mut bytes, mut matches) = (0u64, 0u64, 0u64);
    let mut stop = SearchStop::Complete;
    let mut position = None;
    let mut last_match_position = None;
    'walk: while let Some(item) = walker.next() {
        let entry = match item {
            Ok(entry) => entry,
            Err(error) => {
                if matches!(
                    report_walk_error(sender, error, after),
                    WalkErrorAction::Stop
                ) {
                    return;
                }
                continue;
            }
        };
        if sender.is_closed() {
            return;
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            stop = SearchStop::Deadline;
            position = Some(stopped_position(
                last_match_position.take(),
                after,
                SearchPosition {
                    path: entry.rel,
                    line: 0,
                    byte_offset: None,
                },
            ));
            break;
        }
        while repository_ignores
            .last()
            .is_some_and(|(root, _)| !entry.path.starts_with(root))
            && let Some((_, parent_rules)) = repository_ignores.pop()
        {
            ignore_rules = parent_rules;
        }
        if entry.is_dir {
            let repository = respect_ignore_files && entry.path.join(".git").exists();
            if repository {
                // Limit the reset to this subtree. A later sibling still
                // belongs to its original repository.
                repository_ignores.push((entry.path.clone(), std::mem::take(&mut ignore_rules)));
                collect_ignores(
                    &entry.path,
                    registered_root(guard.roots(), &entry.path),
                    &mut ignore_rules,
                );
            }
            if respect_ignore_files && ignored(&entry.path, true, &ignore_rules) {
                let before_cursor =
                    after.is_some_and(|position| compare_rel(&entry.rel, &position.path).is_lt());
                if !before_cursor && !skip(sender, &entry.rel, SkipReason::Ignored) {
                    return;
                }
                continue;
            }
            if respect_ignore_files && !repository {
                add_ignore_files(&entry.path, &mut ignore_rules);
            }
            if let Err(error) = walker.descend(&entry)
                && matches!(
                    report_walk_error(sender, error, after),
                    WalkErrorAction::Stop
                )
            {
                return;
            }
            continue;
        }
        if let Some(after) = &after
            && compare_rel(&entry.rel, &after.path).is_lt()
        {
            continue;
        }
        if entry.is_link {
            if !skip(sender, &entry.rel, SkipReason::Symlink) {
                return;
            }
            continue;
        }
        if respect_ignore_files
            && (is_ignore_file(&entry.rel) || ignored(&entry.path, false, &ignore_rules))
        {
            // Only a directory the walker refused to enter belongs in the
            // excluded-directory report. Ignored files remain silent.
            continue;
        }
        if glob.is_some_and(|glob| !glob.is_match(&entry.rel)) {
            continue;
        }
        let resume = after.filter(|position| position.path == entry.rel);
        let resumed_file =
            resume.is_some_and(|position| position.line > 0 || position.byte_offset.is_some());
        if files >= file_limit && !resumed_file {
            stop = SearchStop::Files;
            position = Some(SearchPosition {
                path: entry.rel,
                line: 0,
                byte_offset: None,
            });
            break;
        }
        let Ok(metadata) = fs::metadata(&entry.path) else {
            if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                return;
            }
            continue;
        };
        if !metadata.is_file() {
            if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                return;
            }
            continue;
        }
        if metadata.len() > file_bytes_limit {
            if !skip(sender, &entry.rel, SkipReason::TooLarge) {
                return;
            }
            continue;
        }
        if bytes >= byte_limit {
            stop = SearchStop::Bytes;
            position = Some(resume.cloned().unwrap_or_else(|| SearchPosition {
                path: entry.rel.clone(),
                line: 0,
                byte_offset: None,
            }));
            break;
        }
        let resume_line = resume.map_or(0, |position| position.line as usize);
        let byte_cursor = resume.and_then(|position| position.byte_offset);
        let Ok(mut file) = fs::File::open(&entry.path) else {
            if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                return;
            }
            continue;
        };
        let byte_cursor = byte_cursor.map(|offset| offset.min(metadata.len()));
        let line_seek = if let Some(offset) = byte_cursor {
            seek_line_start(&mut file, offset, deadline, sender)
        } else {
            seek_after_lines(&mut file, resume_line, deadline, sender)
        };
        let line_start = match line_seek {
            Ok(CursorSeek::Position(line_start)) => line_start,
            Ok(CursorSeek::Deadline) => {
                stop = SearchStop::Deadline;
                position = after.cloned();
                break 'walk;
            }
            Ok(CursorSeek::Closed) => return,
            Err(_) => {
                if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                    return;
                }
                continue;
            }
        };
        // A line cursor at EOF has no next line to search. An unterminated
        // final line would otherwise look like context for a phantom line.
        if byte_cursor.is_none() && resumed_file && line_start == metadata.len() {
            continue;
        }
        let scan_offset =
            match seek_context_start(&mut file, line_start, context_lines, deadline, sender) {
                Ok(CursorSeek::Position(offset)) => offset,
                Ok(CursorSeek::Deadline) => {
                    stop = SearchStop::Deadline;
                    position = after.cloned();
                    break 'walk;
                }
                Ok(CursorSeek::Closed) => return,
                Err(_) => {
                    if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                        return;
                    }
                    continue;
                }
            };
        let resume_offset = byte_cursor.unwrap_or(line_start);
        let prefix_len = resume_offset.saturating_sub(scan_offset) as usize;
        let line_base = resume_line.saturating_sub(context_lines);
        let start = resume_line - line_base;
        if file.seek(SeekFrom::Start(scan_offset)).is_err() {
            if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                return;
            }
            continue;
        }
        /*
         * A byte cursor can land in the middle of a line. Read that line from
         * its start as context, but charge only bytes at and after the cursor
         * to the current page. A line cursor may similarly rewind for context,
         * but its prefix is eligible only as context below `start`.
         */
        let mut content = Vec::new();
        let mut chunk = vec![0; 65_536];
        let mut byte_stopped = false;
        let mut deadline_stopped = false;
        let mut read_failed = false;
        let mut line_length = LineLength::default();
        let mut oversized = false;
        loop {
            if sender.is_closed() {
                return;
            }
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                deadline_stopped = true;
                break;
            }
            let newly_read = content.len().saturating_sub(prefix_len);
            let remaining = byte_limit.saturating_sub(bytes.saturating_add(newly_read as u64));
            let prefix_remaining = prefix_len.saturating_sub(content.len()) as u64;
            let readable = remaining.saturating_add(prefix_remaining);
            if readable == 0 {
                if scan_offset.saturating_add(content.len() as u64) < metadata.len() {
                    byte_stopped = true;
                }
                break;
            }
            let read_limit = readable.min(chunk.len() as u64) as usize;
            let Ok(read) = file.read(&mut chunk[..read_limit]) else {
                read_failed = true;
                break;
            };
            if read == 0 {
                break;
            }
            content.extend_from_slice(&chunk[..read]);
            if line_length.exceeds_bound(&chunk[..read]) {
                oversized = true;
                break;
            }
        }
        let newly_read = content.len().saturating_sub(prefix_len);
        let read_bytes = newly_read as u64;
        let searched_offset = resume_offset.saturating_add(newly_read as u64);
        let binary = content.contains(&0);
        let invalid_utf8 = std::str::from_utf8(&content)
            .err()
            .is_some_and(|error| error.error_len().is_some());
        if byte_stopped || deadline_stopped {
            truncate_to_complete_lines(&mut content);
            stop = if deadline_stopped {
                SearchStop::Deadline
            } else {
                SearchStop::Bytes
            };
        }
        if read_failed {
            if !resumed_file {
                files += 1;
            }
            bytes = bytes.saturating_add(read_bytes);
            if !skip(sender, &entry.rel, SkipReason::Unreadable) {
                return;
            }
            continue;
        }
        if !resumed_file {
            files += 1;
        }
        bytes = bytes.saturating_add(read_bytes);
        if oversized || (!byte_stopped && !deadline_stopped && line_length.bytes > MAX_LINE_BYTES) {
            if !skip(sender, &entry.rel, SkipReason::TooLarge) {
                return;
            }
            continue;
        }
        if binary {
            if !skip(sender, &entry.rel, SkipReason::Binary) {
                return;
            }
            if byte_stopped || deadline_stopped {
                position = Some(SearchPosition {
                    path: entry.rel,
                    line: resume_line as u32,
                    byte_offset: Some(metadata.len()),
                });
                break 'walk;
            }
            continue;
        }
        if invalid_utf8 {
            if !skip(sender, &entry.rel, SkipReason::NotUtf8) {
                return;
            }
            if byte_stopped || deadline_stopped {
                position = Some(SearchPosition {
                    path: entry.rel,
                    line: resume_line as u32,
                    byte_offset: Some(metadata.len()),
                });
                break 'walk;
            }
            continue;
        }
        let Ok(text) = std::str::from_utf8(&content) else {
            if !skip(sender, &entry.rel, SkipReason::NotUtf8) {
                return;
            }
            continue;
        };
        let Some(scan) = scan_file(
            &entry.rel,
            text,
            line_base,
            start,
            context_lines,
            patterns,
            match_limit,
            matches,
            last_match_position.take(),
            after,
            deadline,
            byte_stopped,
            deadline_stopped,
            searched_offset,
            sender,
        ) else {
            return;
        };
        matches = scan.matches;
        last_match_position = scan.last_match;
        if scan.deferred_file {
            if !resumed_file {
                files = files.saturating_sub(1);
            }
            bytes = bytes.saturating_sub(read_bytes);
        }
        if let Some((reason, next_position)) = scan.stop {
            stop = reason;
            position = Some(next_position);
            break 'walk;
        }
    }
    if let Err(status) = guard.verify_unchanged(guarded_before) {
        let _ = sender.blocking_send(Err(status));
        return;
    }
    let _ = emit(
        sender,
        SearchFilesResponse {
            event: Some(Event::End(SearchEnd {
                stop: stop as i32,
                position,
                files: files as u32,
                bytes,
                matches: matches as u32,
            })),
        },
    );
}

fn parse_deadline(timeout: Option<&str>) -> Result<Option<Instant>, Status> {
    let Some(timeout) = timeout else {
        return Ok(None);
    };
    if timeout.len() < 2 || timeout.len() > 9 {
        return Err(refusal::invalid_argument("invalid grpc-timeout"));
    }
    let (digits, unit) = timeout.split_at(timeout.len() - 1);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(refusal::invalid_argument("invalid grpc-timeout"));
    }
    let value = digits
        .parse::<u64>()
        .map_err(|_| refusal::invalid_argument("invalid grpc-timeout"))?;
    let nanos_per_unit = match unit {
        "H" => 3_600_000_000_000_u64,
        "M" => 60_000_000_000,
        "S" => 1_000_000_000,
        "m" => 1_000_000,
        "u" => 1_000,
        "n" => 1,
        _ => return Err(refusal::invalid_argument("invalid grpc-timeout")),
    };
    let nanos = value
        .checked_mul(nanos_per_unit)
        .ok_or_else(|| refusal::invalid_argument("invalid grpc-timeout"))?;
    Ok(Instant::now().checked_add(Duration::from_nanos(nanos)))
}
fn emit(
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
    response: SearchFilesResponse,
) -> bool {
    sender.blocking_send(Ok(response)).is_ok()
}

fn skip(
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
    path: &str,
    reason: SkipReason,
) -> bool {
    emit(
        sender,
        SearchFilesResponse {
            event: Some(Event::Skipped(Skipped {
                path: path.to_owned(),
                reason: reason as i32,
            })),
        },
    )
}

fn report_walk_error(
    sender: &tokio::sync::mpsc::Sender<Result<SearchFilesResponse, Status>>,
    error: WalkError,
    after: Option<&SearchPosition>,
) -> WalkErrorAction {
    match error {
        WalkError::Path(path) => {
            if !after.is_some_and(|position| compare_rel(&path, &position.path).is_lt()) {
                let _ = skip(sender, &path, SkipReason::Unreadable);
            }
            WalkErrorAction::Continue
        }
        WalkError::Iterator(error) => {
            let _ = emit(
                sender,
                SearchFilesResponse {
                    event: Some(Event::Failure(FileFailure {
                        reason: FileFailureReason::Io as i32,
                        message: error,
                        details: None,
                    })),
                },
            );
            WalkErrorAction::Stop
        }
    }
}

enum WalkErrorAction {
    Continue,
    Stop,
}

enum WalkError {
    Path(String),
    Iterator(String),
}

struct Walker {
    root: PathBuf,
    pending: Vec<Result<Entry, WalkError>>,
}

impl Walker {
    fn file(path: PathBuf) -> Self {
        Self {
            root: path.clone(),
            pending: vec![Ok(Entry {
                rel: String::new(),
                path,
                is_dir: false,
                is_link: false,
                parent: None,
            })],
        }
    }

    fn directory(root: &Path, dir: &Path) -> Result<Self, WalkError> {
        let mut walker = Self {
            root: root.to_path_buf(),
            pending: Vec::new(),
        };
        walker.push_children(dir, None, true)?;
        Ok(walker)
    }

    fn next(&mut self) -> Option<Result<Entry, WalkError>> {
        self.pending.pop()
    }

    fn descend(&mut self, entry: &Entry) -> Result<(), WalkError> {
        self.push_children(&entry.path, Some(entry.rel.clone()), false)
    }

    fn push_children(
        &mut self,
        dir: &Path,
        error_path: Option<String>,
        required: bool,
    ) -> Result<(), WalkError> {
        let iter = match fs::read_dir(dir) {
            Ok(iter) => iter,
            Err(_error) if !required => {
                return Err(WalkError::Path(error_path.unwrap_or_default()));
            }
            Err(error) => {
                return Err(WalkError::Iterator(format!(
                    "directory could not be read: {error}"
                )));
            }
        };
        let mut entries = Vec::new();
        for item in iter {
            let item = item.map_err(|error| WalkError::Iterator(error.to_string()))?;
            let path = item.path();
            if is_fixed(&path) {
                continue;
            }
            let rel = self.relative(&path);
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                entries.push((rel, Err(WalkError::Path(self.relative(&path)))));
                continue;
            };
            let is_link = metadata.file_type().is_symlink();
            let is_dir = metadata.is_dir() && !is_link;
            entries.push((
                rel.clone(),
                Ok(Entry {
                    rel,
                    path,
                    is_dir,
                    is_link,
                    parent: None,
                }),
            ));
        }
        self.push_sorted(entries);
        Ok(())
    }

    fn push_sorted<K: Ord>(&mut self, mut entries: Vec<(K, Result<Entry, WalkError>)>) {
        entries.sort_by(|left, right| left.0.cmp(&right.0));
        self.pending
            .extend(entries.into_iter().rev().map(|(_, entry)| entry));
    }

    fn relative(&self, path: &Path) -> String {
        path.strip_prefix(&self.root).map_or_else(
            |_| path.to_string_lossy().into_owned(),
            |path| path.to_string_lossy().replace('\\', "/"),
        )
    }
}

fn compare_rel(left: &str, right: &str) -> std::cmp::Ordering {
    left.split('/').cmp(right.split('/'))
}

fn compile_glob(pattern: &str) -> Result<Option<Regex>, Status> {
    if pattern.is_empty() {
        return Ok(None);
    }
    let mut source = String::from("^");
    let mut chars = pattern.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' if chars.peek() == Some(&'*') => {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    source.push_str("(?s:(?:.*/))?");
                } else {
                    source.push_str("(?s:.*)");
                }
            }
            '*' => source.push_str("[^/]*"),
            '?' => source.push_str("[^/]"),
            other => source.push_str(&regex::escape(&other.to_string())),
        }
    }
    source.push('$');
    Regex::new(&source)
        .map(Some)
        .map_err(|_| refusal::invalid_argument("invalid glob"))
}

fn matching_spans(line: &str, patterns: &[Regex]) -> Vec<(usize, usize)> {
    let mut spans: Vec<_> = patterns
        .iter()
        .flat_map(|pattern| pattern.find_iter(line).map(|m| (m.start(), m.end())))
        .collect();
    spans.sort_unstable();
    spans.dedup();
    spans
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn deadline_stop_keeps_the_later_reached_position() {
        let after = SearchPosition {
            path: "a.txt".into(),
            line: 1,
            byte_offset: None,
        };
        let stop = SearchPosition {
            path: "b.txt".into(),
            line: 0,
            byte_offset: None,
        };
        assert_eq!(stopped_position(None, Some(&after), stop.clone()), stop);
    }
    #[test]
    fn deadline_stops_discard_an_incomplete_line() {
        let mut content = b"complete\npartial".to_vec();
        truncate_to_complete_lines(&mut content);
        assert_eq!(content, b"complete\n");
    }

    #[test]
    fn line_cursor_resolution_honors_an_expired_deadline() {
        let mut fixture = tempfile::NamedTempFile::new().unwrap();
        fixture.write_all(&b"line\n".repeat(100_000)).unwrap();
        let mut file = fs::File::open(fixture.path()).unwrap();
        let deadline = Instant::now().checked_sub(Duration::from_secs(1));
        let (sender, _receiver) = tokio::sync::mpsc::channel(1);
        assert!(matches!(
            seek_after_lines(&mut file, 100_000, deadline, &sender).unwrap(),
            CursorSeek::Deadline
        ));
    }

    #[test]
    fn walker_iterator_errors_are_structured_stream_failures() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        assert!(matches!(
            report_walk_error(
                &sender,
                WalkError::Iterator("directory iterator failed".to_owned()),
                None,
            ),
            WalkErrorAction::Stop
        ));
        let response = receiver.try_recv().unwrap().unwrap();
        assert!(matches!(
            response.event,
            Some(Event::Failure(failure))
                if failure.reason == FileFailureReason::Io as i32
        ));
    }

    #[test]
    fn unreadable_entry_before_the_cursor_is_silent() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let cursor = SearchPosition {
            path: "b.txt".into(),
            line: 0,
            byte_offset: None,
        };
        assert!(matches!(
            report_walk_error(&sender, WalkError::Path("a.txt".into()), Some(&cursor)),
            WalkErrorAction::Continue
        ));
        assert!(receiver.try_recv().is_err());
        report_walk_error(&sender, WalkError::Path("b.txt".into()), Some(&cursor));
        let response = receiver.try_recv().unwrap().unwrap();
        assert!(matches!(
            response.event,
            Some(Event::Skipped(skipped)) if skipped.path == "b.txt"
        ));
    }
}
