//! The gRPC services the daemon serves: the frozen bootstrap service and the
//! main `stead.machine.v1` services.

use machine_core::{Context, ExecutionPathAck as RegistryAck, ExecutionPathError, facts, refusal};
use machine_protocol::{
    bootstrap::v1::{
        GetInfoRequest, GetInfoResponse,
        bootstrap_service_server::{BootstrapService, BootstrapServiceServer},
    },
    v1::{
        ExecutionPathAck, ExecutionPathFailure, ExecutionPathFailureReason, ExecutionPathReleased,
        GetLimitsRequest, GetLimitsResponse, Limits, ListPathsRequest, ListPathsResponse,
        PathEntry, PrepareWorktreeRemovalRequest, PrepareWorktreeRemovalResponse,
        RegisterExecutionPathUseRequest, RegisterExecutionPathUseResponse,
        ReleaseExecutionPathUseRequest, ReleaseExecutionPathUseResponse,
        ReleaseWorktreeRemovalRequest, ReleaseWorktreeRemovalResponse,
        machine_service_server::{MachineService, MachineServiceServer},
        prepare_worktree_removal_response, register_execution_path_use_response,
        release_execution_path_use_response, release_worktree_removal_response,
    },
};
use tonic::{Request, Response, Status, service::RoutesBuilder};
use uuid::Uuid;

use crate::identity::Identity;

/// Every service, built once per daemon. A layer that adds a service family
/// registers it here.
pub async fn routes(
    context: &Context,
    identity: Identity,
) -> anyhow::Result<tonic::service::Routes> {
    let mut routes = RoutesBuilder::default();
    routes.add_service(BootstrapServiceServer::new(Bootstrap { identity }));
    routes.add_service(MachineServiceServer::new(Machine {
        context: context.clone(),
    }));
    routes.add_service(machine_files::service(context.clone()));
    routes.add_service(machine_jobs::service(context.clone()).await?);
    routes.add_service(machine_git::service(context.clone()));
    routes.add_service(machine_mcp::service(context.clone()));
    Ok(routes.routes())
}

struct Bootstrap {
    identity: Identity,
}

#[tonic::async_trait]
impl BootstrapService for Bootstrap {
    async fn get_info(
        &self,
        request: Request<GetInfoRequest>,
    ) -> Result<Response<GetInfoResponse>, Status> {
        crate::metadata::log(&request);
        Ok(Response::new(GetInfoResponse {
            instance_id: self.identity.instance_id.clone(),
            release: self.identity.release_version.clone(),
            build_id: self.identity.build_id.clone(),
            protocol_version: self.identity.protocol_version,
            boot_id: facts::boot_id(),
            started_at: Some(machine_core::time::timestamp(crate::daemon::started_at())),
            facts: Some(facts::facts()),
            capabilities: capabilities().await,
        }))
    }
}

/// What the box can do: `bash` and `git` with their versions, when on `PATH`.
async fn capabilities() -> Vec<machine_protocol::bootstrap::v1::Capability> {
    let mut capabilities = Vec::new();
    for tool in ["bash", "git"] {
        if std::env::var_os("PATH")
            .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(tool).is_file()))
        {
            capabilities.push(machine_protocol::bootstrap::v1::Capability {
                name: tool.to_owned(),
                version: tool_version(tool).await,
            });
        }
    }
    capabilities
}

/// The first dotted number in `<tool> --version`, as a semantic version.
async fn tool_version(tool: &str) -> String {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        tokio::process::Command::new(tool)
            .arg("--version")
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let Ok(Ok(output)) = output else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&output.stdout);
    text.split(|c: char| c.is_whitespace() || c == '(' || c == ')' || c == '-')
        .find(|word| {
            word.split('.').count() >= 2 && word.split('.').all(|part| part.parse::<u32>().is_ok())
        })
        .map(|word| {
            let mut parts: Vec<&str> = word.split('.').collect();
            parts.truncate(3);
            while parts.len() < 3 {
                parts.push("0");
            }
            parts.join(".")
        })
        .unwrap_or_default()
}

struct Machine {
    context: Context,
}

#[tonic::async_trait]
impl MachineService for Machine {
    async fn list_paths(
        &self,
        request: Request<ListPathsRequest>,
    ) -> Result<Response<ListPathsResponse>, Status> {
        crate::metadata::log(&request);
        let paths = self
            .context
            .entries()
            .into_iter()
            .map(|entry| {
                let path = entry.path.to_string_lossy().into_owned();
                PathEntry {
                    filesystem_bytes: entry
                        .recursive
                        .then(|| facts::disk_total_bytes(&path))
                        .flatten(),
                    path,
                    recursive: entry.recursive,
                }
            })
            .collect();
        let instruction_file = Some(
            self.context
                .instruction_file()
                .to_string_lossy()
                .into_owned(),
        );
        Ok(Response::new(ListPathsResponse {
            paths,
            instruction_file,
        }))
    }

    async fn get_limits(
        &self,
        request: Request<GetLimitsRequest>,
    ) -> Result<Response<GetLimitsResponse>, Status> {
        crate::metadata::log(&request);
        let limits = self.context.limits();
        Ok(Response::new(GetLimitsResponse {
            limits: Some(Limits {
                max_running_jobs: limits.max_running_jobs,
                max_job_output_bytes: limits.job_output_bytes,
            }),
        }))
    }

    async fn register_execution_path_use(
        &self,
        request: Request<RegisterExecutionPathUseRequest>,
    ) -> Result<Response<RegisterExecutionPathUseResponse>, Status> {
        crate::metadata::log(&request);
        let request = request.into_inner();
        let guard = self.context.guard();
        let registered = if request.file_operation {
            self.context
                .execution_paths
                .register_file_use(&request.use_id, &guard, &request.path)
        } else {
            self.context
                .execution_paths
                .register_use(&request.use_id, &guard, &request.path)
        };
        let result = registered.map_or_else(
            |error| {
                register_execution_path_use_response::Result::Failure(execution_path_failure(error))
            },
            |ack| register_execution_path_use_response::Result::Ack(ack_message(ack)),
        );
        Ok(Response::new(RegisterExecutionPathUseResponse {
            result: Some(result),
        }))
    }

    async fn prepare_worktree_removal(
        &self,
        request: Request<PrepareWorktreeRemovalRequest>,
    ) -> Result<Response<PrepareWorktreeRemovalResponse>, Status> {
        crate::metadata::log(&request);
        let request = request.into_inner();
        let result = self
            .context
            .execution_paths
            .prepare_removal(
                &request.operation_id,
                &self.context.guard(),
                &request.path,
                request.force,
            )
            .map_or_else(
                |error| {
                    prepare_worktree_removal_response::Result::Failure(execution_path_failure(
                        error,
                    ))
                },
                |ack| prepare_worktree_removal_response::Result::Ack(ack_message(ack)),
            );
        Ok(Response::new(PrepareWorktreeRemovalResponse {
            result: Some(result),
        }))
    }

    async fn release_execution_path_use(
        &self,
        request: Request<ReleaseExecutionPathUseRequest>,
    ) -> Result<Response<ReleaseExecutionPathUseResponse>, Status> {
        crate::metadata::log(&request);
        let ack = parse_ack(request.into_inner().ack)?;
        let result = self.context.execution_paths.release_use(ack).map_or_else(
            |error| {
                release_execution_path_use_response::Result::Failure(execution_path_failure(error))
            },
            |_| release_execution_path_use_response::Result::Released(ExecutionPathReleased {}),
        );
        Ok(Response::new(ReleaseExecutionPathUseResponse {
            result: Some(result),
        }))
    }

    async fn release_worktree_removal(
        &self,
        request: Request<ReleaseWorktreeRemovalRequest>,
    ) -> Result<Response<ReleaseWorktreeRemovalResponse>, Status> {
        crate::metadata::log(&request);
        let ack = parse_ack(request.into_inner().ack)?;
        let result = self
            .context
            .execution_paths
            .release_removal(ack)
            .map_or_else(
                |error| {
                    release_worktree_removal_response::Result::Failure(execution_path_failure(
                        error,
                    ))
                },
                |_| release_worktree_removal_response::Result::Released(ExecutionPathReleased {}),
            );
        Ok(Response::new(ReleaseWorktreeRemovalResponse {
            result: Some(result),
        }))
    }
}

fn ack_message(ack: RegistryAck) -> ExecutionPathAck {
    ExecutionPathAck {
        epoch: ack.epoch().to_string(),
        evidence_id: ack.evidence_id().to_string(),
    }
}

fn parse_ack(ack: Option<ExecutionPathAck>) -> Result<RegistryAck, Status> {
    let Some(ack) = ack else {
        return Err(refusal::invalid_argument(
            "The execution path acknowledgement is required.",
        ));
    };
    let epoch = Uuid::parse_str(&ack.epoch)
        .map_err(|_| refusal::invalid_argument("The execution path acknowledgement is invalid."))?;
    let evidence_id = Uuid::parse_str(&ack.evidence_id)
        .map_err(|_| refusal::invalid_argument("The execution path acknowledgement is invalid."))?;
    Ok(RegistryAck::from_parts(epoch, evidence_id))
}

fn execution_path_failure(error: ExecutionPathError) -> ExecutionPathFailure {
    ExecutionPathFailure {
        reason: execution_path_failure_reason(error) as i32,
    }
}

fn execution_path_failure_reason(error: ExecutionPathError) -> ExecutionPathFailureReason {
    match error {
        ExecutionPathError::Busy => ExecutionPathFailureReason::Busy,
        ExecutionPathError::Capacity => ExecutionPathFailureReason::Capacity,
        ExecutionPathError::InvalidIdentifier => ExecutionPathFailureReason::InvalidIdentifier,
        ExecutionPathError::IdentifierConflict => ExecutionPathFailureReason::IdentifierConflict,
        ExecutionPathError::StaleEpoch => ExecutionPathFailureReason::StaleEpoch,
        ExecutionPathError::UseNotFound => ExecutionPathFailureReason::UseNotFound,
        ExecutionPathError::RemovalNotFound => ExecutionPathFailureReason::RemovalNotFound,
        ExecutionPathError::UseConflict => ExecutionPathFailureReason::UseConflict,
        ExecutionPathError::RemovalConflict => ExecutionPathFailureReason::RemovalConflict,
        ExecutionPathError::RemovalStarted => ExecutionPathFailureReason::RemovalStarted,
        ExecutionPathError::RequestMismatch => ExecutionPathFailureReason::RequestMismatch,
        ExecutionPathError::PathAdmissionChanged => {
            ExecutionPathFailureReason::PathAdmissionChanged
        }
        ExecutionPathError::DirectoryMissing => ExecutionPathFailureReason::DirectoryMissing,
        ExecutionPathError::NotDirectory => ExecutionPathFailureReason::NotDirectory,
        ExecutionPathError::PhysicalPathChanged => ExecutionPathFailureReason::PhysicalPathChanged,
        ExecutionPathError::TopologyChanged => ExecutionPathFailureReason::TopologyChanged,
        ExecutionPathError::PhysicalEvidenceUnavailable => {
            ExecutionPathFailureReason::PhysicalEvidenceUnavailable
        }
        ExecutionPathError::MountedTarget => ExecutionPathFailureReason::MountedTarget,
        ExecutionPathError::NestedMount => ExecutionPathFailureReason::NestedMount,
    }
}

#[cfg(test)]
mod tests {
    use super::tool_version;
    use std::{fs, os::unix::fs::PermissionsExt, time::Instant};

    #[tokio::test]
    async fn hung_version_probe_times_out() {
        let dir = tempfile::tempdir().unwrap();
        let command = dir.path().join("hung-version");
        fs::write(&command, "#!/bin/sh\nexec sleep 10\n").unwrap();
        fs::set_permissions(&command, fs::Permissions::from_mode(0o700)).unwrap();

        let started = Instant::now();
        assert!(tool_version(command.to_str().unwrap()).await.is_empty());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }
}
