#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Fixture failures fail the test"
)]

mod common;

use std::{path::Path, time::Duration};

use machine_protocol::v1::{
    EntryKind, FindPathsRequest, PathMatch, PathWalkEnd, PathWalkStop,
    file_service_client::FileServiceClient, find_paths_response::Event,
};
use tonic::{Code, transport::Channel};

fn request(path: &Path, pattern: &str, entry_budget: u32) -> FindPathsRequest {
    FindPathsRequest {
        path: path.to_str().unwrap().to_owned(),
        pattern: pattern.to_owned(),
        entry_budget,
    }
}

async fn walk(
    client: &mut FileServiceClient<Channel>,
    request: FindPathsRequest,
) -> (Vec<PathMatch>, PathWalkEnd) {
    let mut stream = client.find_paths(request).await.unwrap().into_inner();
    let mut paths = Vec::new();
    while let Some(frame) = stream.message().await.unwrap() {
        match frame.event.unwrap() {
            Event::Match(found) => paths.push(found),
            Event::End(end) => {
                assert!(stream.message().await.unwrap().is_none());
                return (paths, end);
            }
        }
    }
    panic!("a bounded walk must send its final accounting");
}

#[tokio::test]
async fn finds_files_and_directories_without_opening_candidate_contents() {
    let machine = common::Machine::new();
    let root = machine.root();
    for name in ["dist", "node_modules", "senseshift-firmware"] {
        std::fs::create_dir(root.join(name)).unwrap();
        std::fs::write(root.join(name).join("a.ts"), [0xff]).unwrap();
    }
    std::fs::write(root.join(".gitignore"), "dist/\n").unwrap();
    std::fs::write(root.join(".env"), [0xff]).unwrap();
    std::fs::write(root.join("%2e%2e"), [0xff]).unwrap();
    std::fs::write(root.join("literal*.ts"), [0xff]).unwrap();
    std::os::unix::fs::symlink(root.join("senseshift-firmware"), root.join("alias")).unwrap();
    let (_child, channel) = machine.attach().await;
    let mut client = FileServiceClient::new(channel);

    let (matches, end) = walk(&mut client, request(root, "**", 50)).await;
    let paths: Vec<_> = matches
        .iter()
        .map(|entry| (entry.components.join("/"), entry.kind()))
        .collect();
    assert_eq!(end.stop(), PathWalkStop::Complete);
    assert_eq!(
        paths,
        [
            ("%2e%2e".to_owned(), EntryKind::File),
            (".env".to_owned(), EntryKind::File),
            ("literal*.ts".to_owned(), EntryKind::File),
            ("senseshift-firmware".to_owned(), EntryKind::Directory),
            ("senseshift-firmware/a.ts".to_owned(), EntryKind::File),
        ]
    );
    assert_eq!(
        walk(&mut client, request(root, "literal%2A.ts", 50))
            .await
            .0
            .len(),
        1
    );
    assert!(
        walk(&mut client, request(root, "dist/**/*.ts", 50))
            .await
            .0
            .is_empty()
    );
    let (inside, _) = walk(&mut client, request(&root.join("dist"), "**/*.ts", 50)).await;
    assert_eq!(inside[0].components, ["a.ts"]);
}

#[tokio::test]
async fn refuses_invalid_pattern_and_scope_alias() {
    let machine = common::Machine::new();
    let root = machine.root();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), root.join("alias")).unwrap();
    std::os::unix::fs::symlink(root, root.join("inside-alias")).unwrap();
    let (_child, channel) = machine.attach().await;
    let mut client = FileServiceClient::new(channel);
    for pattern in ["", "/x", "x//y", "../x", "a%2fb", "%2e%2e", "[a]"] {
        assert_eq!(
            client
                .find_paths(request(root, pattern, 5))
                .await
                .unwrap_err()
                .code(),
            Code::InvalidArgument
        );
    }
    for path in [
        root.join("alias"),
        root.join("inside-alias"),
        root.join("inside-alias/alias"),
        outside.path().to_owned(),
    ] {
        match client.find_paths(request(&path, "**", 5)).await {
            Ok(response) => assert_eq!(
                response.into_inner().message().await.unwrap_err().code(),
                Code::PermissionDenied,
            ),
            Err(status) => assert_eq!(status.code(), Code::PermissionDenied),
        }
    }
}

#[tokio::test]
async fn a_wide_directory_spends_work_before_its_first_candidate() {
    let machine = common::Machine::new();
    let root = machine.root();
    for index in 0..1024 {
        std::fs::write(root.join(format!("entry-{index:04}")), []).unwrap();
    }
    let (_child, channel) = machine.attach().await;
    let mut client = FileServiceClient::new(channel);
    let (matches, end) = walk(&mut client, request(root, "**", 32)).await;
    assert!(matches.is_empty());
    assert_eq!(end.stop(), PathWalkStop::EntryBound);
    assert_eq!(end.entries_examined, 32);
    let (all, end) = walk(&mut client, request(root, "**", 2048)).await;
    assert_eq!(end.stop(), PathWalkStop::Complete);
    assert!(end.entries_examined >= 1024);
    assert!(all.iter().any(|entry| entry.components == ["entry-1023"]));

    let mut stream = client
        .find_paths(request(root, "**", 2048))
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        stream.message().await.unwrap().unwrap().event,
        Some(Event::Match(_))
    ));
    drop(stream);
    let (_, end) = tokio::time::timeout(
        Duration::from_secs(2),
        walk(&mut client, request(root, "**", 32)),
    )
    .await
    .unwrap();
    assert_eq!(end.stop(), PathWalkStop::EntryBound);
}

#[tokio::test]
async fn a_policy_read_bound_ends_the_walk_without_late_candidates() {
    let machine = common::Machine::new();
    let root = machine.root();
    std::fs::write(root.join("a"), []).unwrap();
    std::fs::create_dir(root.join("b")).unwrap();
    std::fs::write(root.join("b/child"), []).unwrap();
    std::fs::write(root.join("c"), []).unwrap();
    let (_child, channel) = machine.attach().await;
    let mut client = FileServiceClient::new(channel);
    for policy in [vec![b'x'; 1024 * 1024 + 1], b"child\n\xff\n".to_vec()] {
        std::fs::write(root.join("b/.ignore"), policy).unwrap();
        let (paths, end) = walk(&mut client, request(root, "**", 32)).await;
        assert_eq!(end.stop(), PathWalkStop::Io);
        let names: Vec<_> = paths.iter().map(|path| path.components.join("/")).collect();
        assert_eq!(names, ["a", "b"]);
    }
}
