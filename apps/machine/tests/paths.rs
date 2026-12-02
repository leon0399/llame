#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::wildcard_enum_match_arm,
    clippy::too_many_lines
)]

mod common;

use std::{collections::HashMap, os::unix::fs::symlink, path::Path};

use machine_protocol::v1::{
    CreateJobRequest, EntryKind, FileFailureReason, GetEntryRequest, GetLimitsRequest,
    GetRepositoryRequest, ListDirectoryRequest, ListPathsRequest, ReadLinesRequest,
    ReplaceTextRequest, SearchBounds, SearchFilesRequest, WriteFileRequest, WriteMode,
    file_service_client::FileServiceClient, get_entry_response,
    git_service_client::GitServiceClient, job_service_client::JobServiceClient,
    machine_service_client::MachineServiceClient, read_lines_response, replace_text_response,
    write_file_response,
};
use tonic::Code;

fn absolute(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn read_request(path: &Path) -> ReadLinesRequest {
    ReadLinesRequest {
        path: absolute(path),
        start_line: 1,
        limit: 0,
        max_bytes: 0,
    }
}

fn write_request(
    request_id: &str,
    path: &Path,
    content: &[u8],
    mode: WriteMode,
) -> WriteFileRequest {
    WriteFileRequest {
        request_id: request_id.into(),
        path: absolute(path),
        content: content.to_vec(),
        mode: mode as i32,
        create_parents: true,
    }
}

fn search_request(path: &Path) -> SearchFilesRequest {
    SearchFilesRequest {
        path: absolute(path),
        glob: String::new(),
        patterns: vec!["notes".into()],
        literal: true,
        ignore_case: false,
        context_lines: 0,
        respect_ignore_files: false,
        after: None,
        bounds: Some(SearchBounds::default()),
    }
}

async fn read_text(
    client: &mut FileServiceClient<tonic::transport::Channel>,
    path: &Path,
) -> Vec<String> {
    let response = client
        .read_lines(read_request(path))
        .await
        .unwrap()
        .into_inner();
    let Some(read_lines_response::Result::Lines(lines)) = response.result else {
        panic!("{} is not readable", path.display());
    };
    lines.lines
}

#[tokio::test]
async fn exact_entries_admit_file_operations_only() {
    let machine = common::Machine::new();
    let outside = machine.home.path().canonicalize().unwrap().join("outside");
    std::fs::create_dir(&outside).unwrap();
    let notes = outside.join("notes.md");
    std::fs::write(&notes, "kept\n").unwrap();
    machine.cli(&["paths", "add", notes.to_str().unwrap()]);

    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel.clone());
    let response = files
        .get_entry(GetEntryRequest {
            path: absolute(&notes),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Entry(entry)) = response.result else {
        panic!("an exact entry did not admit its own file");
    };
    assert_eq!(entry.kind, EntryKind::File as i32);
    assert_eq!(read_text(&mut files, &notes).await, ["kept"]);

    for path in [outside.join("sibling.md"), outside.join("notes.md/child")] {
        let status = files
            .get_entry(GetEntryRequest {
                path: absolute(&path),
            })
            .await
            .unwrap_err();
        assert_eq!(status.code(), Code::PermissionDenied, "{}", path.display());
    }

    let status = files
        .list_directory(ListDirectoryRequest {
            path: absolute(&outside),
            offset: 0,
            limit: 0,
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);

    let status = files
        .search_files(search_request(&notes))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);

    let status = JobServiceClient::new(channel.clone())
        .create_job(CreateJobRequest {
            job_id: "0".repeat(32),
            owner: "owner-a".into(),
            command: "true".into(),
            cwd: Some(absolute(&notes)),
            env: HashMap::new(),
            timeout: None,
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);

    let status = GitServiceClient::new(channel)
        .get_repository(GetRepositoryRequest {
            path: absolute(&notes),
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);
}

#[tokio::test]
async fn an_exact_entry_creates_its_file_and_refuses_a_missing_parent() {
    let machine = common::Machine::new();
    let outside = machine.home.path().canonicalize().unwrap().join("outside");
    std::fs::create_dir(&outside).unwrap();
    let created = outside.join("created.md");
    let orphan = outside.join("missing-dir/orphan.md");
    machine.cli(&["paths", "add", created.to_str().unwrap()]);
    machine.cli(&["paths", "add", orphan.to_str().unwrap()]);

    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel);
    let missing = files
        .get_entry(GetEntryRequest {
            path: absolute(&created),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Failure(failure)) = missing.result else {
        panic!("a missing exact entry must still have a stat result");
    };
    assert_eq!(failure.reason, FileFailureReason::NotFound as i32);
    assert_eq!(missing.canonical_path, Some(absolute(&created)));

    let orphan_response = files
        .get_entry(GetEntryRequest {
            path: absolute(&orphan),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Failure(failure)) = orphan_response.result else {
        panic!("a missing suffix must still have a stat result");
    };
    assert_eq!(failure.reason, FileFailureReason::NotFound as i32);
    assert_eq!(orphan_response.canonical_path, Some(absolute(&orphan)));

    let response = files
        .write_file(write_request(
            "create",
            &created,
            b"new\n",
            WriteMode::Create,
        ))
        .await
        .unwrap()
        .into_inner();
    let Some(write_file_response::Result::Written(written)) = response.result else {
        panic!("an exact entry did not admit creation under an existing parent");
    };
    assert!(written.created);
    assert_eq!(read_text(&mut files, &created).await, ["new"]);

    let response = files
        .write_file(write_request(
            "create-parent",
            &orphan,
            b"new\n",
            WriteMode::Create,
        ))
        .await
        .unwrap()
        .into_inner();
    let Some(write_file_response::Result::Failure(failure)) = response.result else {
        panic!("an exact entry created its missing parent");
    };
    assert_eq!(failure.reason, FileFailureReason::Io as i32);
    assert!(!outside.join("missing-dir").exists());
}

#[tokio::test]
async fn a_missing_suffix_reports_the_destination_through_an_existing_ancestor() {
    let machine = common::Machine::new();
    let root = machine.root();
    let canonical_parent = root.join("canonical-parent");
    let alias = root.join("alias");
    std::fs::create_dir(&canonical_parent).unwrap();
    symlink(&canonical_parent, &alias).unwrap();
    let requested = alias.join("missing.md");
    let canonical = canonical_parent.join("missing.md");

    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel);
    let response = files
        .get_entry(GetEntryRequest {
            path: absolute(&requested),
        })
        .await
        .unwrap()
        .into_inner();

    let Some(get_entry_response::Result::Failure(failure)) = response.result else {
        panic!("a missing suffix must return a not-found result");
    };
    assert_eq!(failure.reason, FileFailureReason::NotFound as i32);
    assert_eq!(response.canonical_path, Some(absolute(&canonical)));
}

#[tokio::test]
async fn non_utf8_resolved_destinations_omit_canonical_evidence() {
    use std::os::unix::ffi::OsStrExt;

    let machine = common::Machine::new();
    let root = machine.root();
    let pinned = root.join("pinned-\u{fffd}");
    std::fs::create_dir(&pinned).unwrap();
    let destination = root.join(std::ffi::OsStr::from_bytes(b"pinned-\xff"));
    std::fs::create_dir(&destination).unwrap();
    std::fs::write(destination.join("existing.md"), "outside pin").unwrap();
    symlink(&destination, pinned.join("alias")).unwrap();

    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel);
    let existing = files
        .get_entry(GetEntryRequest {
            path: absolute(&pinned.join("alias/existing.md")),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Entry(entry)) = existing.result else {
        panic!("the registered destination must have an entry");
    };
    assert_eq!(entry.canonical_path, None);

    let missing = files
        .get_entry(GetEntryRequest {
            path: absolute(&pinned.join("alias/missing.md")),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Failure(failure)) = missing.result else {
        panic!("the absent destination must remain not found");
    };
    assert_eq!(failure.reason, FileFailureReason::NotFound as i32);
    assert_eq!(missing.canonical_path, None);
}

#[tokio::test]
async fn an_admitted_link_is_edited_in_place_and_an_unregistered_target_is_refused() {
    let machine = common::Machine::new();
    let outside = machine.home.path().canonicalize().unwrap().join("outside");
    std::fs::create_dir(&outside).unwrap();
    let target = outside.join("target.md");
    let link = outside.join("link.md");
    let secret = outside.join("secret.md");
    let secret_link = outside.join("secret-link.md");
    std::fs::write(&target, "before\n").unwrap();
    std::fs::write(&secret, "private\n").unwrap();
    symlink(&target, &link).unwrap();
    symlink(&secret, &secret_link).unwrap();
    machine.cli(&["paths", "add", link.to_str().unwrap()]);
    machine.cli(&["paths", "add", target.to_str().unwrap()]);
    machine.cli(&["paths", "add", secret_link.to_str().unwrap()]);

    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel);

    let response = files
        .get_entry(GetEntryRequest {
            path: absolute(&link),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Entry(entry)) = response.result else {
        panic!("an exact link must have stat metadata");
    };
    assert_eq!(entry.link_target, Some(absolute(&target)));
    assert_eq!(entry.target_kind, Some(EntryKind::File as i32));

    let status = files
        .read_lines(read_request(&secret_link))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);

    let response = files
        .replace_text(ReplaceTextRequest {
            request_id: "edit-link".into(),
            path: absolute(&link),
            old_text: "before".into(),
            new_text: "after".into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        response.result,
        Some(replace_text_response::Result::Replaced(_))
    ));
    assert_eq!(read_text(&mut files, &target).await, ["after"]);
    assert!(
        std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(std::fs::read_link(&link).unwrap(), target);
}

#[tokio::test]
async fn recursive_links_to_exact_targets_keep_file_admission_and_hide_listing_targets() {
    let machine = common::Machine::new();
    let target = machine.home.path().join("target.md");
    let link = machine.root().join("link.md");
    std::fs::write(&target, "before\n").unwrap();
    symlink(&target, &link).unwrap();
    machine.cli(&["paths", "add", target.to_str().unwrap()]);
    let (_child, channel) = machine.attach().await;
    let mut files = FileServiceClient::new(channel);
    let response = files
        .get_entry(GetEntryRequest {
            path: absolute(&link),
        })
        .await
        .unwrap()
        .into_inner();
    let Some(get_entry_response::Result::Entry(entry)) = response.result else {
        panic!("an admitted link must have stat metadata");
    };
    assert_eq!(entry.link_target, Some(absolute(&target)));
    assert_eq!(entry.target_kind, Some(EntryKind::File as i32));
    assert_eq!(read_text(&mut files, &link).await, ["before"]);
    let response = files
        .replace_text(ReplaceTextRequest {
            request_id: "mixed-link-edit".into(),
            path: absolute(&link),
            old_text: "before".into(),
            new_text: "after".into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        response.result,
        Some(replace_text_response::Result::Replaced(_))
    ));
    let response = files
        .write_file(write_request(
            "mixed-link-write",
            &link,
            b"written\n",
            WriteMode::Replace,
        ))
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        response.result,
        Some(write_file_response::Result::Written(_))
    ));
    assert_eq!(read_text(&mut files, &link).await, ["written"]);
    assert_eq!(std::fs::read_link(&link).unwrap(), target);
    assert_eq!(
        files
            .search_files(search_request(&link))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let response = files
        .list_directory(ListDirectoryRequest {
            path: absolute(machine.root()),
            offset: 0,
            limit: 0,
        })
        .await
        .unwrap()
        .into_inner();
    let Some(machine_protocol::v1::list_directory_response::Result::Directory(directory)) =
        response.result
    else {
        panic!("the recursive root must remain listable");
    };
    let entry = directory
        .entries
        .iter()
        .find(|entry| entry.name == "link.md")
        .unwrap();
    assert_eq!(entry.link_target, None);
    assert_eq!(entry.target_kind, Some(EntryKind::Unspecified as i32));
}

#[tokio::test]
async fn the_machine_instruction_file_is_a_deduped_exact_entry() {
    let machine = common::Machine::new();
    let (_child, channel) = machine.attach().await;
    let instruction = machine.instruction_file();
    let config = machine.config_dir().join("config.toml");
    let mut machines = MachineServiceClient::new(channel.clone());
    let response = machines
        .list_paths(ListPathsRequest::default())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        response.instruction_file.as_deref(),
        Some(absolute(&instruction).as_str())
    );
    assert_eq!(
        response
            .paths
            .iter()
            .filter(|root| !root.recursive)
            .map(|root| root.path.as_str())
            .collect::<Vec<_>>(),
        vec![absolute(&instruction)]
    );

    let mut files = FileServiceClient::new(channel.clone());
    let status = files
        .get_entry(GetEntryRequest {
            path: absolute(&config),
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);
    let status = files
        .list_directory(ListDirectoryRequest {
            path: absolute(&machine.config_dir()),
            offset: 0,
            limit: 0,
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::PermissionDenied);

    let response = files
        .write_file(write_request(
            "instruction",
            &instruction,
            b"Machine guidance.\n",
            WriteMode::Create,
        ))
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        response.result,
        Some(write_file_response::Result::Written(_))
    ));
    assert_eq!(
        read_text(&mut files, &instruction).await,
        ["Machine guidance."]
    );

    machine.cli(&["paths", "add", instruction.to_str().unwrap()]);
    let response = machines
        .list_paths(ListPathsRequest::default())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        response
            .paths
            .iter()
            .filter(|root| root.path == absolute(&instruction))
            .count(),
        1
    );
}

#[tokio::test]
async fn manually_replaced_configuration_preserves_directory_scope_and_limits() {
    let machine = common::Machine::new();
    let root = absolute(&machine.root().canonicalize().unwrap());
    let config = machine.config_dir().join("config.toml");
    let legacy = format!("roots = [\"/\", \"{root}\"]\n[limits]\nmax_running_jobs = 7\n");
    std::fs::write(&config, &legacy).unwrap();

    let stderr = machine.cli_failure(&["paths", "list"]);
    assert!(stderr.contains("unknown field `roots`"), "{stderr}");
    assert_eq!(std::fs::read_to_string(&config).unwrap(), legacy);

    std::fs::write(
        &config,
        format!("paths = [\"/**\", \"{root}/**\"]\n[limits]\nmax_running_jobs = 7\n"),
    )
    .unwrap();

    let (_child, channel) = machine.attach().await;
    let mut machines = MachineServiceClient::new(channel.clone());
    let response = machines
        .list_paths(ListPathsRequest::default())
        .await
        .unwrap()
        .into_inner();
    assert!(
        response
            .paths
            .iter()
            .any(|entry| entry.path == "/" && entry.recursive)
    );
    assert!(
        response
            .paths
            .iter()
            .any(|entry| entry.path == root && entry.recursive)
    );
    let limits = machines
        .get_limits(GetLimitsRequest::default())
        .await
        .unwrap()
        .into_inner()
        .limits
        .unwrap();
    assert_eq!(limits.max_running_jobs, 7);

    let mut files = FileServiceClient::new(channel);
    let response = files
        .write_file(write_request(
            "reach",
            &machine.root().join("reach.txt"),
            b"reachable\n",
            WriteMode::Create,
        ))
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        response.result,
        Some(write_file_response::Result::Written(_))
    ));
}

#[test]
fn paths_migrate_is_not_a_command_and_changes_no_configuration() {
    let machine = common::Machine::new();
    let config = machine.config_dir().join("config.toml");
    let backup = machine.config_dir().join("config.toml.bak");
    let original = "roots = [\"/srv\"]\n";
    std::fs::write(&config, original).unwrap();
    let error = machine.cli_failure(&["paths", "migrate"]);
    assert!(
        error.contains("unrecognized subcommand 'migrate'"),
        "{error}"
    );
    assert_eq!(std::fs::read_to_string(&config).unwrap(), original);
    assert!(!backup.exists());
}

#[test]
fn exact_add_refuses_normalized_recursive_serialization() {
    let machine = common::Machine::new();
    let config = machine.config_dir().join("config.toml");
    let original = std::fs::read_to_string(&config).unwrap();
    for suffix in ["/**/", "/**/.", "/**/child/.."] {
        let path = format!("{}{suffix}", machine.home.path().display());
        let error = machine.cli_failure(&["paths", "add", &path]);
        assert!(error.contains("recursive"), "{error}");
        assert_eq!(std::fs::read_to_string(&config).unwrap(), original);
    }
}

#[test]
fn recursive_add_and_remove_accept_relative_paths() {
    let machine = common::Machine::new();
    let relative = machine.root().strip_prefix("/").unwrap();
    for operation in ["add", "remove"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_llame-machine"))
            .current_dir("/")
            .env("LLAME_MACHINE_CONFIG_DIR", machine.config_dir())
            .env("LLAME_MACHINE_STATE_DIR", machine.state_dir())
            .args([
                "paths",
                operation,
                relative.to_str().unwrap(),
                "--recursive",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert!(
        !machine
            .cli(&["paths", "list"])
            .contains(machine.root().to_str().unwrap())
    );
}

#[test]
fn paths_remove_matches_the_canonical_directory() {
    let machine = common::Machine::new();
    let real = machine.root().join("real");
    std::fs::create_dir(&real).unwrap();
    let link = machine.root().join("link");
    symlink(&real, &link).unwrap();
    let canonical = absolute(&real.canonicalize().unwrap());

    machine.cli(&["paths", "add", link.to_str().unwrap(), "--recursive"]);
    assert!(machine.cli(&["paths", "list"]).contains(&canonical));

    machine.cli(&["paths", "remove", link.to_str().unwrap(), "--recursive"]);
    assert!(!machine.cli(&["paths", "list"]).contains(&canonical));
}
