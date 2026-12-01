//! `FileService`: entries, bytes, lines, mutations, and search.
mod mutate;
mod read;

use std::sync::{Arc, LazyLock};

use machine_core::{
    Context, ExecutionPathAck as RegistryAck, ExecutionPathError, IdempotencyCache,
};
use machine_protocol::v1::{
    GetEntryRequest, GetEntryResponse, ListDirectoryRequest, ListDirectoryResponse,
    ReadBytesRequest, ReadBytesResponse, ReadLinesRequest, ReadLinesResponse, ReplaceTextRequest,
    ReplaceTextResponse, SearchFilesRequest, SearchFilesResponse, WriteFileRequest,
    WriteFileResponse,
    file_service_server::{FileService, FileServiceServer},
};
use tokio::sync::Semaphore;
use tonic::{Request, Response, Status};
use uuid::Uuid;

const MAX_BLOCKING_FILE_TASKS: usize = 8;
static BLOCKING_FILE_TASKS: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_BLOCKING_FILE_TASKS)));

pub(crate) async fn run_blocking<T, F>(panic_message: &'static str, task: F) -> Result<T, Status>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let permit = BLOCKING_FILE_TASKS
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| Status::internal("file blocking executor closed"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        task()
    })
    .await
    .map_err(|_| Status::internal(panic_message))
}

pub fn service(context: Context) -> FileServiceServer<Files> {
    FileServiceServer::new(Files {
        context,
        writes: IdempotencyCache::default(),
        replaces: IdempotencyCache::default(),
    })
}

pub struct Files {
    context: Context,
    writes: IdempotencyCache<Result<WriteFileResponse, Status>>,
    replaces: IdempotencyCache<Result<ReplaceTextResponse, Status>>,
}

fn parse_execution_path_ack(
    ack: Option<machine_protocol::v1::ExecutionPathAck>,
) -> Result<RegistryAck, Status> {
    let Some(ack) = ack else {
        return Err(Status::invalid_argument(
            "The execution path acknowledgement is required.",
        ));
    };
    let epoch = Uuid::parse_str(&ack.epoch)
        .map_err(|_| Status::invalid_argument("The execution path acknowledgement is invalid."))?;
    let evidence_id = Uuid::parse_str(&ack.evidence_id)
        .map_err(|_| Status::invalid_argument("The execution path acknowledgement is invalid."))?;
    Ok(RegistryAck::from_parts(epoch, evidence_id))
}

fn verify_file_use(
    context: &Context,
    path: &str,
    ack: Option<machine_protocol::v1::ExecutionPathAck>,
) -> Result<(), Status> {
    context
        .execution_paths
        .verify_file_use_for_path(parse_execution_path_ack(ack)?, &context.guard(), path)
        .map_err(|_: ExecutionPathError| {
            Status::failed_precondition("Execution path protection could not be verified.")
        })
}

fn verify_read_use(
    context: &Context,
    path: &str,
    ack: Option<machine_protocol::v1::ExecutionPathAck>,
) -> Result<(), Status> {
    context
        .execution_paths
        .verify_read_use_for_path(parse_execution_path_ack(ack)?, &context.guard(), path)
        .map_err(|_: ExecutionPathError| {
            Status::failed_precondition("Execution path protection could not be verified.")
        })
}

type Stream<T> = tokio_stream::wrappers::ReceiverStream<Result<T, Status>>;

#[tonic::async_trait]
impl FileService for Files {
    async fn get_entry(
        &self,
        request: Request<GetEntryRequest>,
    ) -> Result<Response<GetEntryResponse>, Status> {
        let request = request.into_inner();
        verify_read_use(&self.context, &request.path, request.execution_path_ack)?;
        Ok(Response::new(read::get_entry(
            &self.context,
            &request.path,
        )?))
    }
    async fn get_entry_control(
        &self,
        request: Request<GetEntryRequest>,
    ) -> Result<Response<GetEntryResponse>, Status> {
        let request = request.into_inner();
        Ok(Response::new(read::get_entry(
            &self.context,
            &request.path,
        )?))
    }
    async fn list_directory(
        &self,
        request: Request<ListDirectoryRequest>,
    ) -> Result<Response<ListDirectoryResponse>, Status> {
        let request = request.into_inner();
        verify_read_use(&self.context, &request.path, request.execution_path_ack)?;
        let context = self.context.clone();
        let response = run_blocking("directory listing task panicked", move || {
            read::list_directory(&context, &request.path, request.offset, request.limit)
        })
        .await??;
        Ok(Response::new(response))
    }
    async fn list_directory_control(
        &self,
        request: Request<ListDirectoryRequest>,
    ) -> Result<Response<ListDirectoryResponse>, Status> {
        let request = request.into_inner();
        let context = self.context.clone();
        let response = run_blocking("directory listing task panicked", move || {
            read::list_directory(&context, &request.path, request.offset, request.limit)
        })
        .await??;
        Ok(Response::new(response))
    }
    type ReadBytesStream = Stream<ReadBytesResponse>;
    type ReadBytesControlStream = Stream<ReadBytesResponse>;
    async fn read_bytes(
        &self,
        request: Request<ReadBytesRequest>,
    ) -> Result<Response<Self::ReadBytesStream>, Status> {
        let request = request.into_inner();
        verify_read_use(&self.context, &request.path, request.execution_path_ack)?;
        Ok(Response::new(
            read::read_bytes(&self.context, &request.path, request.offset, request.limit).await?,
        ))
    }
    async fn read_bytes_control(
        &self,
        request: Request<ReadBytesRequest>,
    ) -> Result<Response<Self::ReadBytesControlStream>, Status> {
        let request = request.into_inner();
        Ok(Response::new(
            read::read_bytes(&self.context, &request.path, request.offset, request.limit).await?,
        ))
    }
    async fn read_lines(
        &self,
        request: Request<ReadLinesRequest>,
    ) -> Result<Response<ReadLinesResponse>, Status> {
        let request = request.into_inner();
        verify_read_use(&self.context, &request.path, request.execution_path_ack)?;
        let context = self.context.clone();
        let response = run_blocking("line read task panicked", move || {
            read::read_lines(
                &context,
                &request.path,
                request.start_line,
                request.limit,
                request.max_bytes,
            )
        })
        .await??;
        Ok(Response::new(response))
    }
    async fn read_lines_control(
        &self,
        request: Request<ReadLinesRequest>,
    ) -> Result<Response<ReadLinesResponse>, Status> {
        let request = request.into_inner();
        let context = self.context.clone();
        let response = run_blocking("line read task panicked", move || {
            read::read_lines(
                &context,
                &request.path,
                request.start_line,
                request.limit,
                request.max_bytes,
            )
        })
        .await??;
        Ok(Response::new(response))
    }
    async fn write_file(
        &self,
        request: Request<WriteFileRequest>,
    ) -> Result<Response<WriteFileResponse>, Status> {
        let request = request.into_inner();
        verify_file_use(
            &self.context,
            &request.path,
            request.execution_path_ack.clone(),
        )?;
        let key = request.request_id.clone();
        let context = self.context.clone();
        self.writes
            .run(&key, move || async move {
                mutate::write(&context, request).await
            })
            .await
            .map_err(|_| Status::internal("idempotent work panicked"))?
            .map(Response::new)
    }
    async fn replace_text(
        &self,
        request: Request<ReplaceTextRequest>,
    ) -> Result<Response<ReplaceTextResponse>, Status> {
        let request = request.into_inner();
        verify_file_use(
            &self.context,
            &request.path,
            request.execution_path_ack.clone(),
        )?;
        let key = request.request_id.clone();
        let context = self.context.clone();
        self.replaces
            .run(&key, move || async move {
                mutate::replace(&context, request).await
            })
            .await
            .map_err(|_| Status::internal("idempotent work panicked"))?
            .map(Response::new)
    }
    type SearchFilesStream = Stream<SearchFilesResponse>;
    async fn search_files(
        &self,
        request: Request<SearchFilesRequest>,
    ) -> Result<Response<Self::SearchFilesStream>, Status> {
        let path = request.get_ref().path.clone();
        let ack = request.get_ref().execution_path_ack.clone();
        verify_file_use(&self.context, &path, ack)?;
        machine_grep::search(&self.context, request)
            .await
            .map(Response::new)
    }
}
