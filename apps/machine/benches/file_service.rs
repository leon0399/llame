#![expect(
    clippy::expect_used,
    reason = "A failed benchmark fixture must stop timing"
)]

use std::{fs, sync::Arc};

use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use machine_core::{Config, ConfigHandle, Context, ExecutionPathRegistry};
use machine_protocol::v1::{
    FileFailureReason, ReplaceTextRequest, SearchBounds, SearchFilesRequest, SearchStop,
    file_service_client::FileServiceClient, replace_text_response, search_files_response,
};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_stream::{StreamExt, wrappers::TcpListenerStream};
use tonic::transport::{Channel, Server};

const REPLACE_SIZES: [usize; 2] = [64 * 1024, 256 * 1024];
const PAGE_BYTES: u64 = 32 * 1024;

struct Fixture {
    _directory: TempDir,
    context: Context,
    search_path: String,
    search_bytes: u64,
    replace_paths: [String; 2],
}

impl Fixture {
    fn new() -> Self {
        let directory = TempDir::new().expect("temporary benchmark directory");
        let root = directory.path().canonicalize().expect("absolute test root");
        let config_path = root.join("config.toml");
        Config {
            paths: vec![format!("{}/**", root.display())],
            ..Config::default()
        }
        .save(&config_path)
        .expect("save benchmark configuration");
        let context = Context {
            config: Arc::new(
                ConfigHandle::open(config_path).expect("load benchmark configuration"),
            ),
            execution_paths: Arc::new(ExecutionPathRegistry::new()),
            config_dir: root.clone(),
            state_dir: root.join("state"),
        };

        let search_path = root.join("search.txt");
        let mut search_contents = format!("{}\n", "a".repeat(127)).repeat(2048);
        search_contents.push_str("unique search marker\n");
        fs::write(&search_path, &search_contents).expect("seed search fixture");

        let replace_paths = REPLACE_SIZES.map(|size| {
            let path = root.join(format!("replace-{size}.txt"));
            fs::write(&path, vec![b'a'; size]).expect("seed replacement fixture");
            path.display().to_string()
        });

        Self {
            _directory: directory,
            context,
            search_path: search_path.display().to_string(),
            search_bytes: search_contents.len() as u64,
            replace_paths,
        }
    }

    async fn connect(&self) -> FileServiceClient<Channel> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind benchmark service");
        let address = listener.local_addr().expect("read benchmark address");
        let service = machine_files::service(self.context.clone());
        let incoming = TcpListenerStream::new(listener).map(|accepted| {
            let stream = accepted?;
            stream.set_nodelay(true)?;
            Ok::<_, std::io::Error>(stream)
        });
        std::mem::drop(tokio::spawn(async move {
            Server::builder()
                .add_service(service)
                .serve_with_incoming(incoming)
                .await
                .expect("run benchmark service");
        }));
        let channel = Channel::from_shared(format!("http://{address}"))
            .expect("build benchmark endpoint")
            .tcp_nodelay(true)
            .connect()
            .await
            .expect("connect benchmark client");
        FileServiceClient::new(channel)
    }
}

async fn search_pages(mut client: FileServiceClient<Channel>, mut request: SearchFilesRequest) {
    let mut matches = 0;
    loop {
        let mut stream = client
            .search_files(request.clone())
            .await
            .expect("start search page")
            .into_inner();
        let end = loop {
            let response = stream
                .message()
                .await
                .expect("read search response")
                .expect("search must emit an end event");
            if let Some(search_files_response::Event::End(end)) = response.event {
                break end;
            }
        };
        matches += end.matches;
        if end.stop == SearchStop::Complete as i32 {
            assert_eq!(matches, 1);
            return;
        }
        let next = end.position.expect("a partial page must have a cursor");
        assert_ne!(request.after.as_ref(), Some(&next));
        request.after = Some(next);
    }
}

async fn replace_near_matches(mut client: FileServiceClient<Channel>, request: ReplaceTextRequest) {
    let response = client
        .replace_text(request)
        .await
        .expect("run replacement")
        .into_inner();
    assert!(matches!(
        response.result,
        Some(replace_text_response::Result::Failure(failure))
            if failure.reason == FileFailureReason::TextNotFound as i32
    ));
}

fn file_service(criterion: &mut Criterion) {
    let fixture = Fixture::new();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("benchmark runtime");
    let client = runtime.block_on(fixture.connect());
    let search = SearchFilesRequest {
        path: fixture.search_path.clone(),
        patterns: vec!["unique search marker".into()],
        literal: true,
        bounds: Some(SearchBounds {
            bytes: Some(PAGE_BYTES),
            ..SearchBounds::default()
        }),
        ..SearchFilesRequest::default()
    };
    let mut group = criterion.benchmark_group("machine_file_service");
    group.throughput(Throughput::Bytes(fixture.search_bytes));
    group.bench_function("paged_search", |bencher| {
        bencher
            .to_async(&runtime)
            .iter(|| search_pages(client.clone(), search.clone()));
    });

    for (size, path) in REPLACE_SIZES.into_iter().zip(&fixture.replace_paths) {
        let replace = ReplaceTextRequest {
            path: path.clone(),
            old_text: format!("{}b", "a".repeat(1023)),
            new_text: "replacement".into(),
            // An empty request id bypasses replay. This case never writes the file.
            request_id: String::new(),
        };
        group.throughput(Throughput::Bytes(size as u64));
        group.bench_function(
            BenchmarkId::new("replace_text_near_matches", size),
            |bencher| {
                bencher
                    .to_async(&runtime)
                    .iter(|| replace_near_matches(client.clone(), replace.clone()));
            },
        );
    }
    group.finish();
}

criterion_group!(benchmarks, file_service);
criterion_main!(benchmarks);
