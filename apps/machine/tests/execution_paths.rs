#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Fixture setup and RPC failures fail the calling test"
)]

mod common;

use std::path::Path;

use machine_protocol::v1::{
    ExecutionPathAck, ExecutionPathFailureReason, PrepareWorktreeRemovalRequest,
    RegisterExecutionPathUseRequest, ReleaseExecutionPathUseRequest, ReleaseWorktreeRemovalRequest,
    machine_service_client::MachineServiceClient, prepare_worktree_removal_response,
    register_execution_path_use_response,
};
use tonic::Code;

fn absolute(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[tokio::test]
async fn execution_path_acknowledgements_install_protection_before_returning() {
    let machine = common::Machine::new();
    let target = machine.root().join("checkout");
    std::fs::create_dir(&target).unwrap();
    let (_child, channel) = machine.attach().await;
    let mut client = MachineServiceClient::new(channel);

    let registered = client
        .register_execution_path_use(RegisterExecutionPathUseRequest {
            use_id: "use-1".into(),
            path: absolute(&target),
            file_operation: false,
        })
        .await
        .unwrap()
        .into_inner();
    let Some(register_execution_path_use_response::Result::Ack(ack)) = registered.result else {
        panic!("execution path use did not return an acknowledgement");
    };
    assert!(!ack.epoch.is_empty());
    assert!(!ack.evidence_id.is_empty());

    let prepared = client
        .prepare_worktree_removal(PrepareWorktreeRemovalRequest {
            operation_id: "operation-1".into(),
            path: absolute(&target),
            force: false,
        })
        .await
        .unwrap()
        .into_inner();
    let Some(prepare_worktree_removal_response::Result::Failure(failure)) = prepared.result else {
        panic!("a protected path accepted removal preparation");
    };
    assert_eq!(
        failure.reason,
        ExecutionPathFailureReason::UseConflict as i32
    );

    client
        .release_execution_path_use(ReleaseExecutionPathUseRequest {
            ack: Some(ack.clone()),
        })
        .await
        .unwrap();

    let prepared = client
        .prepare_worktree_removal(PrepareWorktreeRemovalRequest {
            operation_id: "operation-1".into(),
            path: absolute(&target),
            force: false,
        })
        .await
        .unwrap()
        .into_inner();
    let Some(prepare_worktree_removal_response::Result::Ack(removal_ack)) = prepared.result else {
        panic!("removal preparation did not return an acknowledgement");
    };
    client
        .release_worktree_removal(ReleaseWorktreeRemovalRequest {
            ack: Some(removal_ack),
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn file_operation_registers_an_exact_file_use() {
    let machine = common::Machine::new();
    let target = machine.root().join("file");
    std::fs::write(&target, b"content").unwrap();
    let (_child, channel) = machine.attach().await;
    let mut client = MachineServiceClient::new(channel);

    let registered = client
        .register_execution_path_use(RegisterExecutionPathUseRequest {
            use_id: "file-use".into(),
            path: absolute(&target),
            file_operation: true,
        })
        .await
        .unwrap()
        .into_inner();
    assert!(matches!(
        registered.result,
        Some(register_execution_path_use_response::Result::Ack(_))
    ));
}

#[tokio::test]
async fn malformed_execution_path_acknowledgement_is_typed_invalid_argument() {
    let machine = common::Machine::new();
    let (_child, channel) = machine.attach().await;
    let mut client = MachineServiceClient::new(channel);

    let status = client
        .release_execution_path_use(ReleaseExecutionPathUseRequest {
            ack: Some(ExecutionPathAck {
                epoch: "not-a-uuid".into(),
                evidence_id: "also-not-a-uuid".into(),
            }),
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::InvalidArgument);
    let detail = machine_core::refusal::decode(&status).unwrap();
    assert_eq!(
        detail.reason,
        machine_protocol::v1::ErrorReason::InvalidArgument as i32
    );
    assert!(!status.message().contains("not-a-uuid"));
}
