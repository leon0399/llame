//! Atomic `WriteFile` and exact `ReplaceText` operations.

use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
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

/// Where `old` occurs in `text`, each with its lines and one line of context.
fn ambiguous_text(text: &str, positions: &[usize], old_len: usize, count: usize) -> AmbiguousText {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let line_of = |offset: usize| {
        text.as_bytes()[..offset]
            .split(|byte| *byte == b'\n')
            .count()
            - 1
    };
    let occurrences = positions
        .iter()
        .take(MAX_OCCURRENCES)
        .map(|&position| {
            let first = line_of(position);
            let last = line_of(position + old_len.saturating_sub(1));
            let start = first.saturating_sub(1);
            let end = (last + 1).min(lines.len().saturating_sub(1));
            let excerpt = lines[start..=end]
                .iter()
                .map(|line| {
                    let end = line
                        .char_indices()
                        .map(|(i, _)| i)
                        .take_while(|i| *i <= MAX_EXCERPT_LINE_BYTES)
                        .last()
                        .unwrap_or(0);
                    if line.len() <= MAX_EXCERPT_LINE_BYTES {
                        (*line).to_owned()
                    } else {
                        line[..end].to_owned()
                    }
                })
                .collect();
            Occurrence {
                line: first as u32 + 1,
                excerpt,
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

#[allow(clippy::naive_bytecount)]
fn line_count(bytes: &[u8]) -> u32 {
    if bytes.is_empty() {
        return 0;
    }
    let breaks = bytes.iter().filter(|b| **b == b'\n').count();
    (breaks + usize::from(bytes.last() != Some(&b'\n'))) as u32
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
    tokio::task::spawn_blocking(move || write_blocking(&context, &request))
        .await
        .map_err(|_| Status::internal("write task panicked"))?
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
    tokio::task::spawn_blocking(move || replace_blocking(&context, &request))
        .await
        .map_err(|_| Status::internal("replace task panicked"))?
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
    let source = match fs::read(&guarded.canonical) {
        Ok(bytes) => bytes,
        Err(error) => {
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
    let mut positions = Vec::with_capacity(10);
    let mut count = 0usize;
    for (index, window) in source.windows(old.len()).enumerate() {
        if window == old {
            count += 1;
            if positions.len() < 10 {
                positions.push(index);
            }
        }
    }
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
    let start_line = text[..position]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count() as u32
        + 1;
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
            line_count: line_count(&output),
        })),
    })
}
