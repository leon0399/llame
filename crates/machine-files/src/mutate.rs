//! Atomic `WriteFile` and exact `ReplaceText` operations.

use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    sync::{LazyLock, Mutex},
};

use machine_core::{Context, refusal};
use machine_protocol::v1::{
    AmbiguousText, FileFailure, FileFailureReason, Occurrence, ReplaceTextRequest,
    ReplaceTextResponse, Replaced, WriteFileRequest, WriteFileResponse, WriteMode, Written,
    file_failure, replace_text_response, write_file_response,
};
use tonic::Status;

static MUTATIONS: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn failure(
    reason: FileFailureReason,
    message: impl Into<String>,
    details: Option<file_failure::Details>,
) -> FileFailure {
    FileFailure {
        reason: reason as i32,
        message: message.into(),
        details,
    }
}

fn file_failure(reason: FileFailureReason, message: impl Into<String>) -> WriteFileResponse {
    WriteFileResponse {
        result: Some(write_file_response::Result::Failure(failure(
            reason, message, None,
        ))),
    }
}

fn replace_failure(
    reason: FileFailureReason,
    message: impl Into<String>,
    details: Option<file_failure::Details>,
) -> ReplaceTextResponse {
    ReplaceTextResponse {
        result: Some(replace_text_response::Result::Failure(failure(
            reason, message, details,
        ))),
    }
}

/// The most occurrences an ambiguity names, and the widest excerpt line.
const MAX_OCCURRENCES: usize = 10;
const MAX_EXCERPT_LINE_BYTES: usize = 200;
const MAX_EXCERPT_BYTES: usize = 8 * 1024;
const MAX_EXCERPT_LINES: usize = 256;
const MAX_REPLACE_INPUT_BYTES: usize = 16 * 1024 * 1024;

fn line_start(text: &str, offset: usize) -> usize {
    text.as_bytes()[..offset]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |index| index + 1)
}

fn previous_line_start(text: &str, start: usize) -> usize {
    if start == 0 {
        return 0;
    }
    text.as_bytes()[..start - 1]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |index| index + 1)
}

fn next_line_start(text: &str, start: usize) -> Option<usize> {
    text.as_bytes()[start..]
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|index| start + index + 1)
}

fn line_end(text: &str, start: usize) -> usize {
    next_line_start(text, start).map_or(text.len(), |next| next.saturating_sub(1))
}

fn excerpt_line(line: &str, budget: usize) -> &str {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let limit = MAX_EXCERPT_LINE_BYTES.min(budget);
    if line.len() <= limit {
        return line;
    }
    let mut end = limit;
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    &line[..end]
}

fn occurrence_excerpt(
    text: &str,
    position: usize,
    old_len: usize,
    bytes_left: &mut usize,
    lines_left: &mut usize,
) -> Vec<String> {
    if *bytes_left == 0 || *lines_left == 0 {
        return Vec::new();
    }
    let first_start = line_start(text, position);
    let last_start = line_start(text, position + old_len.saturating_sub(1));
    let mut current = previous_line_start(text, first_start);
    let mut context_remaining = false;
    let mut excerpt = Vec::new();
    loop {
        if *bytes_left == 0 || *lines_left == 0 {
            break;
        }
        let end = line_end(text, current);
        let line = excerpt_line(&text[current..end], *bytes_left);
        *bytes_left -= line.len();
        *lines_left -= 1;
        excerpt.push(line.to_owned());

        if context_remaining {
            break;
        }
        if current == last_start {
            context_remaining = true;
        }
        let Some(next) = next_line_start(text, current) else {
            break;
        };
        current = next;
    }
    excerpt
}

/// Where `old` occurs in `text`, each with its lines and one line of context.
fn ambiguous_text(text: &str, positions: &[usize], old_len: usize, count: usize) -> AmbiguousText {
    let line_of = |offset: usize| {
        text.as_bytes()[..offset]
            .split(|byte| *byte == b'\n')
            .count()
            - 1
    };
    let mut bytes_left = MAX_EXCERPT_BYTES;
    let mut lines_left = MAX_EXCERPT_LINES;
    let occurrences = positions
        .iter()
        .take(MAX_OCCURRENCES)
        .map(|&position| {
            let first = line_of(position);
            Occurrence {
                line: first as u32 + 1,
                excerpt: occurrence_excerpt(
                    text,
                    position,
                    old_len,
                    &mut bytes_left,
                    &mut lines_left,
                ),
            }
        })
        .collect();
    AmbiguousText {
        count: count.min(u32::MAX as usize) as u32,
        occurrences,
    }
}

#[allow(clippy::wildcard_enum_match_arm)]
fn io_reason(error: &io::Error) -> FileFailureReason {
    match error.kind() {
        io::ErrorKind::NotFound => FileFailureReason::NotFound,
        io::ErrorKind::AlreadyExists => FileFailureReason::AlreadyExists,
        io::ErrorKind::IsADirectory | io::ErrorKind::NotADirectory => FileFailureReason::WrongKind,
        _ => FileFailureReason::Io,
    }
}

fn checked_line_count(breaks: usize, terminal_newline: bool) -> Option<u32> {
    breaks
        .checked_add(usize::from(!terminal_newline))
        .and_then(|count| count.try_into().ok())
}

#[allow(clippy::naive_bytecount)]
fn line_count(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return Some(0);
    }
    let breaks = bytes.iter().filter(|b| **b == b'\n').count();
    checked_line_count(breaks, bytes.last() == Some(&b'\n'))
}

fn find_matches(source: &[u8], pattern: &[u8]) -> (usize, Vec<usize>) {
    let mut prefix = vec![0; pattern.len()];
    let mut prefix_length = 0;
    for index in 1..pattern.len() {
        while prefix_length > 0 && pattern[index] != pattern[prefix_length] {
            prefix_length = prefix[prefix_length - 1];
        }
        if pattern[index] == pattern[prefix_length] {
            prefix_length += 1;
        }
        prefix[index] = prefix_length;
    }

    let mut matched = 0;
    let mut count = 0;
    let mut positions = Vec::with_capacity(MAX_OCCURRENCES);
    for (index, byte) in source.iter().copied().enumerate() {
        while matched > 0 && byte != pattern[matched] {
            matched = prefix[matched - 1];
        }
        if byte == pattern[matched] {
            matched += 1;
            if matched == pattern.len() {
                count += 1;
                if positions.len() < MAX_OCCURRENCES {
                    positions.push(index + 1 - pattern.len());
                }
                matched = prefix[matched - 1];
            }
        }
    }
    (count, positions)
}

enum ReplaceReadError {
    TooLarge,
    Io(io::Error),
}

fn read_replace_source(path: &Path) -> Result<Vec<u8>, ReplaceReadError> {
    let file = fs::File::open(path).map_err(ReplaceReadError::Io)?;
    let mut source = Vec::new();
    file.take(MAX_REPLACE_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut source)
        .map_err(ReplaceReadError::Io)?;
    if source.len() > MAX_REPLACE_INPUT_BYTES {
        return Err(ReplaceReadError::TooLarge);
    }
    Ok(source)
}

fn create_parents(context: &Context, parent: &Path) -> Result<(), FileFailure> {
    // An exact entry may create its own file under an existing parent; only a
    // missing parent needs a directory root to create it.
    if fs::metadata(parent).is_ok_and(|metadata| metadata.is_dir()) {
        return Ok(());
    }
    let guard = context.guard();
    let Some(root) = guard
        .roots()
        .iter()
        .filter(|root| parent.starts_with(root))
        .max_by_key(|root| root.components().count())
    else {
        return Err(failure(
            FileFailureReason::Io,
            "The parent directory is outside registered roots.",
            None,
        ));
    };
    parent.strip_prefix(root).map_err(|_| {
        failure(
            FileFailureReason::Io,
            "The parent directory is outside registered roots.",
            None,
        )
    })?;
    let mut missing = Vec::new();
    let mut current = parent.to_path_buf();
    loop {
        match fs::metadata(&current) {
            Ok(metadata) if metadata.is_dir() => break,
            Ok(_) => {
                return Err(failure(
                    FileFailureReason::WrongKind,
                    "A parent component is not a directory.",
                    None,
                ));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if current == *root {
                    return Err(failure(
                        FileFailureReason::NotFound,
                        "The parent directory does not exist.",
                        None,
                    ));
                }
                missing.push(current.clone());
                current.pop();
            }
            Err(error) if error.kind() == io::ErrorKind::NotADirectory => {
                return Err(failure(
                    FileFailureReason::WrongKind,
                    "A parent component is not a directory.",
                    None,
                ));
            }
            Err(error) => return Err(failure(FileFailureReason::Io, error.to_string(), None)),
        }
    }
    guard
        .resolve(&current.to_string_lossy())
        .map_err(|error| failure(FileFailureReason::Io, error.message(), None))?;
    for directory in missing.into_iter().rev() {
        fs::create_dir(&directory).map_err(|error| {
            if error.kind() == io::ErrorKind::NotADirectory {
                failure(
                    FileFailureReason::WrongKind,
                    "A parent component is not a directory.",
                    None,
                )
            } else {
                failure(FileFailureReason::Io, error.to_string(), None)
            }
        })?;
        guard
            .resolve(&directory.to_string_lossy())
            .map_err(|error| failure(FileFailureReason::Io, error.message(), None))?;
    }
    Ok(())
}
/// Return whether publication completed. A failure syncing the containing directory is ambiguous.
fn publish(
    path: &Path,
    content: &[u8],
    create: bool,
    mode: Option<u32>,
) -> Result<(), (FileFailureReason, String)> {
    let parent = path.parent().unwrap_or_else(|| Path::new("/"));
    let name = format!(
        ".machine-{}-{}.tmp",
        std::process::id(),
        TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let temp = parent.join(name);
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .mode(mode.unwrap_or(0o666));
    let mut file = options
        .open(&temp)
        .map_err(|e| (io_reason(&e), e.to_string()))?;
    let prepared = (|| {
        file.write_all(content)?;
        if let Some(mode) = mode {
            fs::set_permissions(&temp, fs::Permissions::from_mode(mode))?;
        }
        file.sync_all()?;
        drop(file);
        if create {
            fs::hard_link(&temp, path)?;
        } else {
            fs::rename(&temp, path)?;
        }
        Ok::<(), io::Error>(())
    })();
    let _ = fs::remove_file(&temp);
    prepared.map_err(|e| (io_reason(&e), e.to_string()))?;
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| (FileFailureReason::OutcomeUnknown, e.to_string()))
}

pub async fn write(
    context: &Context,
    request: WriteFileRequest,
) -> Result<WriteFileResponse, Status> {
    let context = context.clone();
    crate::run_blocking("write task panicked", move || {
        write_blocking(&context, &request)
    })
    .await?
}

#[allow(clippy::too_many_lines)]
fn write_blocking(
    context: &Context,
    request: &WriteFileRequest,
) -> Result<WriteFileResponse, Status> {
    if request.mode != WriteMode::Create as i32
        && request.mode != WriteMode::Replace as i32
        && request.mode != WriteMode::CreateOrReplace as i32
    {
        return Err(refusal::invalid_argument("Write mode is invalid."));
    }
    let guarded = context.guard().resolve_file(&request.path)?;

    let _lock = MUTATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let target = &guarded.path;
    if request.create_parents
        && let Some(parent) = target.parent()
        && let Err(failure) = create_parents(context, parent)
    {
        return Ok(WriteFileResponse {
            result: Some(write_file_response::Result::Failure(failure)),
        });
    }
    let exists = match fs::symlink_metadata(target) {
        Ok(_) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Ok(file_failure(io_reason(&error), error.to_string())),
    };
    if request.mode == WriteMode::Create as i32 && exists {
        return Ok(file_failure(
            FileFailureReason::AlreadyExists,
            "The target already exists.",
        ));
    }
    if request.mode == WriteMode::Replace as i32 && !exists {
        return Ok(file_failure(
            FileFailureReason::NotFound,
            "The target does not exist.",
        ));
    }
    if exists {
        let meta = match fs::metadata(&guarded.canonical) {
            Ok(metadata) => metadata,
            Err(error) => {
                context.guard().verify_unchanged(&guarded)?;
                return Ok(file_failure(io_reason(&error), error.to_string()));
            }
        };
        if !meta.is_file() {
            return Ok(file_failure(
                FileFailureReason::WrongKind,
                "The target is not a regular file.",
            ));
        }
        // A link path resolves to its target; rename over the resolved path to keep the link intact.
        let path = if guarded.is_link {
            &guarded.canonical
        } else {
            target
        };
        let mode = meta.mode() & 0o777;
        match publish(path, &request.content, false, Some(mode)) {
            Ok(()) => {}
            Err((reason, message)) => {
                context.guard().verify_unchanged(&guarded)?;
                return Ok(file_failure(reason, message));
            }
        }
        context.guard().verify_unchanged(&guarded)?;
        Ok(WriteFileResponse {
            result: Some(write_file_response::Result::Written(Written {
                created: false,
                size: request.content.len() as u64,
            })),
        })
    } else {
        if let Some(parent) = target.parent()
            && !fs::metadata(parent).is_ok_and(|meta| meta.is_dir())
        {
            return Ok(file_failure(
                FileFailureReason::NotFound,
                "The parent directory does not exist.",
            ));
        }
        match publish(target, &request.content, true, None) {
            Ok(()) => {}
            Err((reason, message)) => {
                context.guard().verify_unchanged(&guarded)?;
                return Ok(file_failure(reason, message));
            }
        }
        context.guard().verify_unchanged(&guarded)?;
        Ok(WriteFileResponse {
            result: Some(write_file_response::Result::Written(Written {
                created: true,
                size: request.content.len() as u64,
            })),
        })
    }
}

pub async fn replace(
    context: &Context,
    request: ReplaceTextRequest,
) -> Result<ReplaceTextResponse, Status> {
    let context = context.clone();
    crate::run_blocking("replace task panicked", move || {
        replace_blocking(&context, &request)
    })
    .await?
}

#[allow(clippy::too_many_lines)]
fn replace_blocking(
    context: &Context,
    request: &ReplaceTextRequest,
) -> Result<ReplaceTextResponse, Status> {
    if request.old_text.is_empty() {
        return Err(refusal::invalid_argument("old_text must not be empty."));
    }
    let guarded = context.guard().resolve_file(&request.path)?;
    let _lock = MUTATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let meta = match fs::metadata(&guarded.canonical) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => {
            context.guard().verify_unchanged(&guarded)?;
            return Ok(replace_failure(
                FileFailureReason::WrongKind,
                "The path is not a regular file.",
                None,
            ));
        }
        Err(error) => {
            context.guard().verify_unchanged(&guarded)?;
            return Ok(replace_failure(io_reason(&error), error.to_string(), None));
        }
    };
    if meta.len() > MAX_REPLACE_INPUT_BYTES as u64 {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::FileTooLarge,
            "The file exceeds the replacement input bound.",
            None,
        ));
    }
    let source = match read_replace_source(&guarded.canonical) {
        Ok(bytes) => bytes,
        Err(ReplaceReadError::TooLarge) => {
            context.guard().verify_unchanged(&guarded)?;
            return Ok(replace_failure(
                FileFailureReason::FileTooLarge,
                "The file exceeds the replacement input bound.",
                None,
            ));
        }
        Err(ReplaceReadError::Io(error)) => {
            context.guard().verify_unchanged(&guarded)?;
            return Ok(replace_failure(io_reason(&error), error.to_string(), None));
        }
    };
    let Ok(text) = std::str::from_utf8(&source) else {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::NotUtf8,
            "The file is not valid UTF-8.",
            None,
        ));
    };
    let old = request.old_text.as_bytes();
    let (count, positions) = find_matches(&source, old);
    if count == 0 {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::TextNotFound,
            "The old text was not found.",
            None,
        ));
    }
    if count > 1 {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::TextAmbiguous,
            "The old text occurs more than once.",
            Some(file_failure::Details::AmbiguousText(ambiguous_text(
                text,
                &positions,
                old.len(),
                count,
            ))),
        ));
    }
    let position = positions[0];
    let mut output = Vec::with_capacity(source.len() - old.len() + request.new_text.len());
    output.extend_from_slice(&source[..position]);
    output.extend_from_slice(request.new_text.as_bytes());
    output.extend_from_slice(&source[position + old.len()..]);
    let Some(start_line) = text[..position]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count()
        .checked_add(1)
        .and_then(|line| line.try_into().ok())
    else {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::FileTooLarge,
            "The resulting line number cannot be represented.",
            None,
        ));
    };
    let Some(output_line_count) = line_count(&output) else {
        context.guard().verify_unchanged(&guarded)?;
        return Ok(replace_failure(
            FileFailureReason::FileTooLarge,
            "The resulting line count cannot be represented.",
            None,
        ));
    };
    let result = publish(
        &guarded.canonical,
        &output,
        false,
        Some(meta.mode() & 0o777),
    );
    context.guard().verify_unchanged(&guarded)?;
    if let Err((reason, message)) = result {
        return Ok(replace_failure(reason, message, None));
    }
    Ok(ReplaceTextResponse {
        result: Some(replace_text_response::Result::Replaced(Replaced {
            start_line,
            line_count: output_line_count,
        })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::{collection::vec, prop_assert_eq, proptest};

    proptest! {
        #[test]
        fn match_count_and_retained_offsets_agree_with_byte_windows(
            // A small alphabet makes repeated bytes and overlapping matches common.
            source in vec(0_u8..4, 0..256),
            pattern in vec(0_u8..4, 1..12),
        ) {
            let mut expected_positions: Vec<_> = source
                .windows(pattern.len())
                .enumerate()
                .filter_map(|(offset, window)| (window == pattern).then_some(offset))
                .collect();
            let expected_count = expected_positions.len();
            expected_positions.truncate(10);

            let (count, positions) = find_matches(&source, &pattern);
            prop_assert_eq!(count, expected_count);
            prop_assert_eq!(positions, expected_positions);
        }
    }

    #[test]
    fn finds_overlapping_matches_and_retains_only_the_first_ten_positions() {
        let (count, positions) = find_matches(b"aaaa", b"aa");

        assert_eq!(count, 3);
        assert_eq!(positions, [0, 1, 2]);
    }

    #[test]
    fn ambiguity_excerpts_keep_counts_within_the_total_budget() {
        let line = "x".repeat(MAX_EXCERPT_LINE_BYTES);
        let block = format!("{line}\n").repeat(100);
        let text = format!("{block}{block}");
        let ambiguity = ambiguous_text(&text, &[0, block.len()], block.len(), 2);
        let bytes = ambiguity
            .occurrences
            .iter()
            .flat_map(|occurrence| occurrence.excerpt.iter())
            .map(String::len)
            .sum::<usize>();

        assert_eq!(ambiguity.count, 2);
        assert_eq!(ambiguity.occurrences.len(), 2);
        assert!(bytes <= MAX_EXCERPT_BYTES);
        assert!(
            ambiguity
                .occurrences
                .iter()
                .map(|occurrence| occurrence.excerpt.len())
                .sum::<usize>()
                <= MAX_EXCERPT_LINES
        );
    }

    #[test]
    fn line_count_rejects_unrepresentable_values() {
        assert_eq!(checked_line_count(u32::MAX as usize, false), None);
        assert_eq!(
            checked_line_count((u32::MAX - 1) as usize, false),
            Some(u32::MAX)
        );
    }

    #[test]
    fn bounded_source_read_rejects_input_over_the_replacement_limit()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("source");
        let file = fs::File::create(&path)?;
        file.set_len((MAX_REPLACE_INPUT_BYTES + 1) as u64)?;

        assert!(matches!(
            read_replace_source(&path),
            Err(ReplaceReadError::TooLarge)
        ));
        Ok(())
    }
}
