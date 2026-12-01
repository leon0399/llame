#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Fixture helpers fail the test on setup or RPC errors"
)]
mod common;

use std::{collections::HashMap, time::Duration};

use machine_protocol::v1::{
    CreateJobRequest, ExecutionPathAck, JobState, ListJobsRequest, LostCause, OutputStream,
    ReadOutputRequest, RegisterExecutionPathUseRequest, create_job_response,
    job_service_client::JobServiceClient, machine_service_client::MachineServiceClient,
    register_execution_path_use_response, watch_jobs_response,
};
use tokio::time::timeout;

fn request(id: &str, command: &str) -> CreateJobRequest {
    CreateJobRequest {
        job_id: id.into(),
        owner: "owner-a".into(),
        command: command.into(),
        cwd: None,
        env: HashMap::new(),
        timeout: None,
        execution_path_use: None,
    }
}

async fn create(
    client: &mut JobServiceClient<tonic::transport::Channel>,
    id: &str,
    command: &str,
) -> machine_protocol::v1::Job {
    match client
        .create_job(request(id, command))
        .await
        .unwrap()
        .into_inner()
        .result
        .unwrap()
    {
        create_job_response::Result::Job(job) => job,
        create_job_response::Result::Failure(failure) => panic!("unexpected failure: {failure:?}"),
    }
}

async fn register_root_use(
    client: &mut MachineServiceClient<tonic::transport::Channel>,
    path: &std::path::Path,
) -> ExecutionPathAck {
    let response = client
        .register_execution_path_use(RegisterExecutionPathUseRequest {
            use_id: "use-0123456789abcdef0123456789".into(),
            path: path.to_string_lossy().into_owned(),
            file_operation: false,
        })
        .await
        .unwrap()
        .into_inner();
    let Some(register_execution_path_use_response::Result::Ack(ack)) = response.result else {
        panic!("root execution-path registration failed");
    };
    ack
}

async fn wait_settled(
    client: &mut JobServiceClient<tonic::transport::Channel>,
    id: &str,
) -> machine_protocol::v1::Job {
    timeout(Duration::from_secs(5), async {
        loop {
            let jobs = client
                .list_jobs(ListJobsRequest {})
                .await
                .unwrap()
                .into_inner()
                .jobs;
            if let Some(job) = jobs
                .into_iter()
                .find(|job| job.id == id && job.state != JobState::Running as i32)
            {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn creates_watches_reads_duplicate_and_deletes_jobs() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let mut watch = client
        .watch_jobs(machine_protocol::v1::WatchJobsRequest {})
        .await
        .unwrap()
        .into_inner();
    let snapshot_end = timeout(Duration::from_secs(2), watch.message())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        snapshot_end.event,
        Some(watch_jobs_response::Event::SnapshotEnd(_))
    ));
    let id = "0123456789abcdef0123456789abcdef";
    let first = create(&mut client, id, "printf 'hello world\\n'; sleep 0.2").await;
    let second = create(&mut client, id, "printf 'should-not-run'").await;
    assert_eq!(first.created_at, second.created_at);
    let mut duplicate = request(id, "false");
    duplicate.cwd = Some("/etc".into());
    let existing = client
        .create_job(duplicate)
        .await
        .unwrap()
        .into_inner()
        .result
        .unwrap();
    assert!(matches!(existing, create_job_response::Result::Job(_)));
    let settled = timeout(Duration::from_secs(3), async {
        loop {
            let event = watch.message().await.unwrap().unwrap();
            if let Some(watch_jobs_response::Event::Job(job)) = event.event
                && job.id == id
                && job.state == JobState::Succeeded as i32
            {
                return job;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(settled.stdout.unwrap().bytes, 12);
    let mut output = client
        .read_output(ReadOutputRequest {
            job_id: id.into(),
            owner: "owner-a".into(),
            stream: OutputStream::Stdout as i32,
            offset: 6,
            limit: 0,
        })
        .await
        .unwrap()
        .into_inner();
    let chunk = output.message().await.unwrap().unwrap();
    assert_eq!(chunk.offset, 6);
    assert_eq!(chunk.data, b"world\n");
    client
        .delete_job(machine_protocol::v1::DeleteJobRequest {
            request_id: "delete-a".into(),
            job_id: id.into(),
            owner: "owner-a".into(),
        })
        .await
        .unwrap();
    client
        .delete_job(machine_protocol::v1::DeleteJobRequest {
            request_id: "delete-a".into(),
            job_id: id.into(),
            owner: "owner-a".into(),
        })
        .await
        .unwrap();
    let wrong_owner = client
        .delete_job(machine_protocol::v1::DeleteJobRequest {
            request_id: "delete-a".into(),
            job_id: id.into(),
            owner: "owner-b".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(wrong_owner.code(), tonic::Code::NotFound);
    assert!(!machine.state_dir().join("jobs").join(id).exists());
}

#[tokio::test]
async fn reports_failed_exit_and_hides_jobs_from_wrong_owner() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "1123456789abcdef0123456789abcdef";
    create(&mut client, id, "printf failure >&2; exit 7").await;
    let job = wait_settled(&mut client, id).await;
    assert_eq!(job.state, JobState::Failed as i32);
    assert_eq!(job.exit_code, Some(7));
    assert_eq!(job.stderr.unwrap().bytes, 7);
    let error = client
        .get_job(machine_protocol::v1::GetJobRequest {
            job_id: id.into(),
            owner: "owner-b".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code(), tonic::Code::NotFound);
}

#[tokio::test]
async fn create_job_requires_matching_execution_path_evidence() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut machine_client = MachineServiceClient::new(channel.clone());
    let ack = register_root_use(&mut machine_client, machine.root()).await;
    let mut client = JobServiceClient::new(channel);
    let valid = CreateJobRequest {
        job_id: "2123456789abcdef0123456789abcdef".into(),
        owner: "owner-a".into(),
        command: "true".into(),
        cwd: Some(machine.root().to_string_lossy().into_owned()),
        env: HashMap::new(),
        timeout: None,
        execution_path_use: Some(ack.clone()),
    };
    assert!(matches!(
        client.create_job(valid).await.unwrap().into_inner().result,
        Some(create_job_response::Result::Job(_))
    ));

    let mut wrong = ack;
    wrong.evidence_id = "22222222-2222-4222-8222-222222222222".into();
    let status = client
        .create_job(CreateJobRequest {
            job_id: "3123456789abcdef0123456789abcdef".into(),
            owner: "owner-a".into(),
            command: "true".into(),
            cwd: Some(machine.root().to_string_lossy().into_owned()),
            env: HashMap::new(),
            timeout: None,
            execution_path_use: Some(wrong),
        })
        .await
        .unwrap_err();
    assert_eq!(status.code(), tonic::Code::FailedPrecondition);
}

#[tokio::test]
async fn cancel_kills_process_group_and_timeout_expires() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "2123456789abcdef0123456789abcdef";
    create(&mut client, id, "sleep 30 & wait").await;
    let cancelled = client
        .cancel_job(machine_protocol::v1::CancelJobRequest {
            request_id: "cancel-a".into(),
            job_id: id.into(),
            owner: "owner-a".into(),
        })
        .await
        .unwrap()
        .into_inner()
        .job
        .unwrap();
    assert_eq!(cancelled.state, JobState::Cancelled as i32);
    let error = client
        .cancel_job(machine_protocol::v1::CancelJobRequest {
            request_id: "cancel-a".into(),
            job_id: id.into(),
            owner: "owner-b".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code(), tonic::Code::NotFound);
    let timeout_id = "3123456789abcdef0123456789abcdef";
    let mut timed = request(timeout_id, "sleep 30");
    timed.timeout.get_or_insert_with(Default::default).nanos = 100_000_000;
    client.create_job(timed).await.unwrap();
    let timed = wait_settled(&mut client, timeout_id).await;
    let stored: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            machine
                .state_dir()
                .join("jobs")
                .join(timeout_id)
                .join("job.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let pid = stored["pid"].as_u64().unwrap() as u32;
    let pid = rustix::process::Pid::from_raw(pid.cast_signed()).unwrap();
    let group_empty = rustix::process::test_kill_process_group(pid)
        .is_err_and(|error| error == rustix::io::Errno::SRCH);
    match timed.state {
        state if state == JobState::TimedOut as i32 => {
            assert!(group_empty, "timed-out job still has a process group");
            assert_eq!(timed.lost_cause, LostCause::Unspecified as i32);
        }
        state if state == JobState::Lost as i32 => {
            assert_eq!(timed.lost_cause, LostCause::CancelUnproved as i32);
        }
        state => panic!("expected a timed-out or unproved job, got {state}"),
    }
    #[cfg(target_os = "linux")]
    assert_eq!(timed.state, JobState::TimedOut as i32);
}
#[tokio::test]
async fn submillisecond_job_timeout_is_not_unlimited() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "3223456789abcdef0123456789abcdef";
    let mut timed = request(id, "sleep 30");
    timed.timeout.get_or_insert_with(Default::default).nanos = 500_000;
    client.create_job(timed).await.unwrap();
    let settled = wait_settled(&mut client, id).await;
    assert!(matches!(
        settled.state,
        state if state == JobState::TimedOut as i32 || state == JobState::Lost as i32
    ));
}
#[tokio::test]
async fn cancellation_drains_output_before_settlement() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "3323456789abcdef0123456789abcdef";
    create(
        &mut client,
        id,
        r#"python3 -c 'import os,time
child=os.fork()
if child == 0:
 os.setsid()
 os.write(1,b"before")
 deadline=time.monotonic()+10
 while not os.path.exists("release-output-holder") and time.monotonic()<deadline:
  time.sleep(0.01)
 os.write(1,b"after")
 os._exit(0)
os._exit(0)' & sleep 30"#,
    )
    .await;
    let output_path = machine.state_dir().join("jobs").join(id).join("stdout");
    timeout(Duration::from_secs(10), async {
        loop {
            if tokio::fs::read(&output_path)
                .await
                .is_ok_and(|bytes| bytes == b"before")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("escaped child started and is holding stdout");
    let cancelled = client
        .cancel_job(machine_protocol::v1::CancelJobRequest {
            request_id: "cancel-output".into(),
            job_id: id.into(),
            owner: "owner-a".into(),
        })
        .await
        .unwrap()
        .into_inner()
        .job
        .unwrap();
    std::fs::write(machine.root().join("release-output-holder"), "").unwrap();
    let stdout = cancelled.stdout.unwrap();
    assert!(stdout.truncated);
    let bytes = std::fs::read(&output_path).unwrap();
    assert_eq!(stdout.bytes, bytes.len() as u64);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn timeout_is_lost_when_a_live_parent_keeps_a_group_member_unreaped() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "4123456789abcdef0123456789abcdef";
    let command = r#"python3 -c 'import os,time
child=os.fork()
if child == 0:
    while True: time.sleep(1)
os.setsid()
open("timeout-helper.pid", "w").write(str(os.getpid()))
os.close(1)
os.close(2)
time.sleep(30)
os.waitpid(child, 0)' & wait"#;
    let mut timed = request(id, command);
    timed.timeout.get_or_insert_with(Default::default).seconds = 1;
    client.create_job(timed).await.unwrap();

    let timed = wait_settled(&mut client, id).await;
    let helper_pid = std::fs::read_to_string(machine.root().join("timeout-helper.pid"))
        .unwrap()
        .trim()
        .parse::<u32>()
        .unwrap();
    let helper_pid = rustix::process::Pid::from_raw(helper_pid.cast_signed()).unwrap();
    let job: serde_json::Value = serde_json::from_slice(
        &std::fs::read(machine.state_dir().join("jobs").join(id).join("job.json")).unwrap(),
    )
    .unwrap();
    let pid = job["pid"].as_u64().unwrap() as u32;
    let pid = rustix::process::Pid::from_raw(pid.cast_signed()).unwrap();
    let group_empty = rustix::process::test_kill_process_group(pid)
        .is_err_and(|error| error == rustix::io::Errno::SRCH);
    let _ = rustix::process::kill_process(helper_pid, rustix::process::Signal::KILL);

    assert!(
        !group_empty,
        "fixture did not retain a process-group member"
    );
    assert_eq!(timed.state, JobState::Lost as i32);
    assert_eq!(timed.lost_cause, LostCause::CancelUnproved as i32);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn normal_exit_kills_survivors_and_bounds_held_output_pipes() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);

    for (id, command) in [
        (
            "8123456789abcdef0123456789abcdef",
            "sleep 30 >/dev/null 2>&1 & exit 0",
        ),
        ("9123456789abcdef0123456789abcdef", "sleep 30 & exit 0"),
    ] {
        create(&mut client, id, command).await;
        let job = timeout(Duration::from_secs(2), wait_settled(&mut client, id))
            .await
            .expect("normal exit should settle promptly");
        match job.state {
            state if state == JobState::Succeeded as i32 => assert_eq!(job.exit_code, Some(0)),
            state if state == JobState::Lost as i32 => {
                assert_eq!(job.lost_cause, LostCause::CancelUnproved as i32);
            }
            state => panic!("expected a successful or unproved stop, got {state}"),
        }

        let stored: serde_json::Value = serde_json::from_slice(
            &std::fs::read(machine.state_dir().join("jobs").join(id).join("job.json")).unwrap(),
        )
        .unwrap();
        let pid = rustix::process::Pid::from_raw(stored["pid"].as_u64().unwrap() as i32).unwrap();
        if job.state == JobState::Succeeded as i32 {
            assert!(
                rustix::process::test_kill_process_group(pid)
                    .is_err_and(|error| error == rustix::io::Errno::SRCH),
                "settled successful job still has a process-group member"
            );
        }
    }
}
#[tokio::test]
async fn enforces_limit_and_truncates_each_output_stream_independently() {
    let machine = common::Machine::new();
    machine.cli(&[
        "limits",
        "set",
        "--max-running-jobs",
        "1",
        "--job-output-bytes",
        "8",
    ]);
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "4123456789abcdef0123456789abcdef";
    create(
        &mut client,
        id,
        "printf 1234567890; printf abcdefghij >&2; sleep 0.4",
    )
    .await;
    let refused = client
        .create_job(request("5123456789abcdef0123456789abcdef", "true"))
        .await
        .unwrap_err();
    assert_eq!(refused.code(), tonic::Code::ResourceExhausted);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let listed = client
        .list_jobs(ListJobsRequest {})
        .await
        .unwrap()
        .into_inner();
    assert_eq!(listed.running, 1);
    let running = listed.jobs.iter().find(|job| job.id == id).unwrap();
    assert!(running.stdout.as_ref().unwrap().truncated);
    assert!(running.stderr.as_ref().unwrap().truncated);
    let finished = wait_settled(&mut client, id).await;
    assert_eq!(finished.state, JobState::Succeeded as i32);
    assert_eq!(finished.stdout.unwrap().bytes, 8);
    assert_eq!(finished.stderr.unwrap().bytes, 8);
}

#[tokio::test]
async fn jobs_outlive_a_dropped_client_connection() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "6123456789abcdef0123456789abcdef";
    create(&mut client, id, "sleep 0.2; printf survived").await;
    drop(client);
    let (_reattached, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let mut watch = client
        .watch_jobs(machine_protocol::v1::WatchJobsRequest {})
        .await
        .unwrap()
        .into_inner();
    let watched = timeout(Duration::from_secs(3), async {
        loop {
            let event = watch.message().await.unwrap().unwrap();
            if let Some(watch_jobs_response::Event::Job(job)) = event.event
                && job.id == id
                && job.state != JobState::Running as i32
            {
                return job;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(watched.state, JobState::Succeeded as i32);
    assert_eq!(watched.stdout.unwrap().bytes, 8);
}

#[tokio::test]
async fn daemon_restart_marks_unfinished_jobs_lost_with_persisted_truncation() {
    let machine = common::Machine::new();
    machine.cli(&["limits", "set", "--job-output-bytes", "8"]);
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "7123456789abcdef0123456789abcdef";
    create(&mut client, id, "head -c 32 /dev/zero; sleep 30").await;
    timeout(Duration::from_secs(2), async {
        loop {
            let jobs = client
                .list_jobs(ListJobsRequest {})
                .await
                .unwrap()
                .into_inner()
                .jobs;
            if jobs
                .iter()
                .any(|job| job.id == id && job.stdout.as_ref().unwrap().truncated)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    machine.cli(&["limits", "set", "--job-output-bytes", "64"]);
    let daemon_pid = machine.daemon_pid().unwrap();
    std::process::Command::new("kill")
        .arg(daemon_pid.to_string())
        .status()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;

    drop(client);
    let (_restarted, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let lost = client
        .list_jobs(ListJobsRequest {})
        .await
        .unwrap()
        .into_inner()
        .jobs
        .into_iter()
        .find(|job| job.id == id)
        .unwrap();
    assert_eq!(lost.state, JobState::Lost as i32);
    assert_eq!(lost.lost_cause, LostCause::DaemonRestarted as i32);
    assert!(lost.stdout.unwrap().truncated);
}
#[tokio::test]
async fn settled_output_bytes_include_the_final_burst() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "8223456789abcdef0123456789abcdef";
    create(&mut client, id, "head -c 1048576 /dev/zero").await;
    let settled = wait_settled(&mut client, id).await;
    let bytes = std::fs::metadata(machine.state_dir().join("jobs").join(id).join("stdout"))
        .unwrap()
        .len();
    assert_eq!(settled.stdout.unwrap().bytes, bytes);
    assert_eq!(bytes, 1_048_576);
}
#[tokio::test]
async fn empty_idempotency_keys_do_not_cache_across_job_ids() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let cancel_ids = [
        "9223456789abcdef0123456789abcdef",
        "a223456789abcdef0123456789abcdef",
    ];
    for id in cancel_ids {
        create(&mut client, id, "sleep 30").await;
    }
    for id in cancel_ids {
        let job = client
            .cancel_job(machine_protocol::v1::CancelJobRequest {
                request_id: String::new(),
                job_id: id.into(),
                owner: "owner-a".into(),
            })
            .await
            .unwrap()
            .into_inner()
            .job
            .unwrap();
        assert_eq!(job.id, id);
        assert_eq!(job.state, JobState::Cancelled as i32);
    }

    let delete_ids = [
        "b223456789abcdef0123456789abcdef",
        "c223456789abcdef0123456789abcdef",
    ];
    for id in delete_ids {
        create(&mut client, id, "true").await;
        wait_settled(&mut client, id).await;
    }
    for id in delete_ids {
        client
            .delete_job(machine_protocol::v1::DeleteJobRequest {
                request_id: String::new(),
                job_id: id.into(),
                owner: "owner-a".into(),
            })
            .await
            .unwrap();
        assert!(!machine.state_dir().join("jobs").join(id).exists());
    }
}
#[cfg(target_os = "linux")]
#[tokio::test]
async fn cancel_after_group_proof_preserves_the_original_exit() {
    let machine = common::Machine::new();
    let (_daemon, channel) = machine.attach().await;
    let mut client = JobServiceClient::new(channel);
    let id = "e223456789abcdef0123456789abcdef";
    create(
        &mut client,
        id,
        "setsid sh -c 'sleep 2; printf late' & exit 0",
    )
    .await;
    let stored: serde_json::Value = serde_json::from_slice(
        &std::fs::read(machine.state_dir().join("jobs").join(id).join("job.json")).unwrap(),
    )
    .unwrap();
    let pid = stored["pid"].as_u64().unwrap() as u32;
    timeout(Duration::from_secs(2), async {
        loop {
            if rustix::process::test_kill_process_group(
                rustix::process::Pid::from_raw(pid.cast_signed()).unwrap(),
            )
            .is_err_and(|error| error == rustix::io::Errno::SRCH)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let job = client
        .cancel_job(machine_protocol::v1::CancelJobRequest {
            request_id: "cancel-after-proof".into(),
            job_id: id.into(),
            owner: "owner-a".into(),
        })
        .await
        .unwrap()
        .into_inner()
        .job
        .unwrap();
    assert_eq!(job.state, JobState::Succeeded as i32);
    assert_eq!(job.exit_code, Some(0));
    assert_eq!(job.lost_cause, LostCause::Unspecified as i32);
    assert!(job.signal.is_none());
}
