//! Shared, bounded worktree inventory coordination.

use machine_protocol::v1::{GitFailure, GitFailureReason, Worktrees};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

pub const SNAPSHOT_TTL: Duration = Duration::from_secs(5);
pub const MAX_SNAPSHOTS: usize = 64;
pub const MAX_ACTIVE_LISTINGS: usize = 2;

pub type ListingResult = Result<Worktrees, GitFailure>;
type ListingFuture = Pin<Box<dyn Future<Output = ListingResult> + Send>>;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct ListingKey {
    pub generation: u64,
    pub source: PathBuf,
}

#[derive(Debug)]
struct SharedListing {
    epoch: u64,
    cancellation: CancellationToken,
    subscribers: AtomicUsize,
    result: Mutex<Option<ListingResult>>,
    notify: Notify,
}

impl SharedListing {
    fn new(epoch: u64) -> Self {
        Self {
            epoch,
            cancellation: CancellationToken::new(),
            subscribers: AtomicUsize::new(1),
            result: Mutex::new(None),
            notify: Notify::new(),
        }
    }

    async fn finish(&self, result: ListingResult) {
        *self.result.lock().await = Some(result);
        self.notify.notify_waiters();
    }

    async fn wait(&self) -> ListingResult {
        loop {
            let notified = self.notify.notified();
            let result = self.result.lock().await.clone();
            if let Some(result) = result {
                return result;
            }
            notified.await;
        }
    }
}

#[derive(Debug)]
pub struct ListingSubscription {
    shared: Arc<SharedListing>,
}

impl ListingSubscription {
    pub async fn wait_until(self, deadline: Instant) -> ListingResult {
        let result = tokio::time::timeout(
            deadline.saturating_duration_since(Instant::now()),
            self.shared.wait(),
        )
        .await;
        match result {
            Ok(result) => result,
            Err(_) => Err(timeout_failure()),
        }
    }
}

impl Drop for ListingSubscription {
    fn drop(&mut self) {
        if self.shared.subscribers.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.shared.cancellation.cancel();
        }
    }
}

struct CachedListing {
    value: Worktrees,
    expires: Instant,
}

#[derive(Default)]
struct CoordinatorState {
    generation: Option<u64>,
    epoch: u64,
    in_flight: HashMap<ListingKey, Arc<SharedListing>>,
    cache: HashMap<ListingKey, CachedListing>,
    order: VecDeque<ListingKey>,
}

#[derive(Clone, Default)]
pub struct ListingCoordinator {
    state: Arc<Mutex<CoordinatorState>>,
}

#[derive(Debug)]
pub enum ListingRead {
    Cached(Worktrees),
    Shared(ListingSubscription),
}

impl ListingCoordinator {
    pub async fn subscribe<F>(
        &self,
        key: ListingKey,
        operation: F,
    ) -> Result<ListingRead, GitFailure>
    where
        F: FnOnce(CancellationToken) -> ListingFuture + Send + 'static,
    {
        let mut start = None;
        let read = {
            let mut state = self.state.lock().await;
            Self::prepare_generation(&mut state, key.generation);
            Self::expire_cache(&mut state);

            if let Some(cached) = state.cache.get(&key) {
                ListingRead::Cached(cached.value.clone())
            } else if let Some(shared) = state.in_flight.get(&key) {
                if shared.epoch != state.epoch || shared.cancellation.is_cancelled() {
                    return Err(busy_failure());
                }
                shared.subscribers.fetch_add(1, Ordering::AcqRel);
                ListingRead::Shared(ListingSubscription {
                    shared: Arc::clone(shared),
                })
            } else if state.in_flight.len() >= MAX_ACTIVE_LISTINGS {
                return Err(busy_failure());
            } else {
                let shared = Arc::new(SharedListing::new(state.epoch));
                state.in_flight.insert(key.clone(), Arc::clone(&shared));
                start = Some((key, shared.clone()));
                ListingRead::Shared(ListingSubscription { shared })
            }
        };

        if let Some((key, shared)) = start {
            let coordinator = self.clone();
            tokio::spawn(async move {
                let result = operation(shared.cancellation.clone()).await;
                coordinator.finish(key, shared, result).await;
            });
        }

        Ok(read)
    }

    pub async fn invalidate_all(&self) {
        let mut state = self.state.lock().await;
        state.epoch = state.epoch.wrapping_add(1);
        state.cache.clear();
        state.order.clear();
    }

    async fn finish(&self, key: ListingKey, shared: Arc<SharedListing>, result: ListingResult) {
        let cache_result = result.clone();
        {
            let mut state = self.state.lock().await;
            if state
                .in_flight
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &shared))
            {
                state.in_flight.remove(&key);
                if shared.epoch == state.epoch
                    && let Ok(value) = cache_result
                {
                    Self::insert_cache(&mut state, key, value);
                }
            }
        }
        shared.finish(result).await;
    }

    fn prepare_generation(state: &mut CoordinatorState, generation: u64) {
        if state.generation == Some(generation) {
            return;
        }
        state.generation = Some(generation);
        state.epoch = state.epoch.wrapping_add(1);
        state.cache.clear();
        state.order.clear();
    }

    fn expire_cache(state: &mut CoordinatorState) {
        let now = Instant::now();
        state.order.retain(|key| {
            state
                .cache
                .get(key)
                .is_some_and(|cached| cached.expires > now)
        });
        state.cache.retain(|key, cached| {
            cached.expires > now && state.order.iter().any(|entry| entry == key)
        });
    }

    fn insert_cache(state: &mut CoordinatorState, key: ListingKey, value: Worktrees) {
        state.cache.insert(
            key.clone(),
            CachedListing {
                value,
                expires: Instant::now() + SNAPSHOT_TTL,
            },
        );
        state.order.retain(|entry| entry != &key);
        state.order.push_back(key);
        while state.order.len() > MAX_SNAPSHOTS {
            if let Some(oldest) = state.order.pop_front() {
                state.cache.remove(&oldest);
            }
        }
    }
}

const fn busy_failure() -> GitFailure {
    GitFailure {
        reason: GitFailureReason::Busy as i32,
        message: String::new(),
        stderr: String::new(),
    }
}

const fn timeout_failure() -> GitFailure {
    GitFailure {
        reason: GitFailureReason::TimedOut as i32,
        message: String::new(),
        stderr: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use machine_protocol::v1::Worktree;
    use std::sync::atomic::AtomicUsize;
    use tokio::time::{Duration, sleep};

    fn value(path: &str) -> Worktrees {
        Worktrees {
            worktrees: vec![Worktree {
                path: path.into(),
                ..Worktree::default()
            }],
            main_root: path.into(),
            observed_at: None,
            expires_at: None,
            complete: true,
        }
    }

    fn key(path: &str) -> ListingKey {
        ListingKey {
            generation: 1,
            source: path.into(),
        }
    }

    #[tokio::test]
    async fn duplicate_readers_share_one_operation() {
        let coordinator = ListingCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let first = coordinator
            .subscribe(key("/repo"), {
                let calls = Arc::clone(&calls);
                move |_| {
                    calls.fetch_add(1, Ordering::Relaxed);
                    Box::pin(async { Ok(value("/repo")) })
                }
            })
            .await
            .unwrap();
        let second = coordinator
            .subscribe(key("/repo"), |_| Box::pin(async { Ok(value("/repo")) }))
            .await
            .unwrap();

        let (ListingRead::Shared(first), ListingRead::Shared(second)) = (first, second) else {
            panic!("expected shared reads")
        };
        assert_eq!(
            first
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap(),
            value("/repo")
        );
        assert_eq!(
            second
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap(),
            value("/repo")
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn distinct_readers_are_bounded() {
        let coordinator = ListingCoordinator::default();
        let gate = Arc::new(tokio::sync::Notify::new());
        let _first = coordinator
            .subscribe(key("/one"), {
                let gate = Arc::clone(&gate);
                move |_| {
                    Box::pin(async move {
                        gate.notified().await;
                        Ok(value("/one"))
                    })
                }
            })
            .await
            .unwrap();
        let _second = coordinator
            .subscribe(key("/two"), {
                let gate = Arc::clone(&gate);
                move |_| {
                    Box::pin(async move {
                        gate.notified().await;
                        Ok(value("/two"))
                    })
                }
            })
            .await
            .unwrap();
        let error = coordinator
            .subscribe(key("/three"), |_| Box::pin(async { Ok(value("/three")) }))
            .await
            .unwrap_err();
        assert_eq!(error.reason, GitFailureReason::Busy as i32);
        gate.notify_waiters();
    }

    #[tokio::test]
    async fn cache_hits_keep_the_same_snapshot_until_expiry() {
        let coordinator = ListingCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let make = |calls: Arc<AtomicUsize>| {
            move |_| -> ListingFuture {
                calls.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(value("/repo")) })
            }
        };
        let first = coordinator
            .subscribe(key("/repo"), make(Arc::clone(&calls)))
            .await
            .unwrap();
        if let ListingRead::Shared(subscription) = first {
            let _ = subscription
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap();
        }
        let second = coordinator
            .subscribe(key("/repo"), make(Arc::clone(&calls)))
            .await
            .unwrap();
        assert!(matches!(second, ListingRead::Cached(_)));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        sleep(SNAPSHOT_TTL + Duration::from_millis(20)).await;
        let third = coordinator
            .subscribe(key("/repo"), make(Arc::clone(&calls)))
            .await
            .unwrap();
        if let ListingRead::Shared(subscription) = third {
            let _ = subscription
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap();
        } else {
            panic!("expired cache must start a new listing");
        }
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn one_reader_drop_keeps_shared_work_alive() {
        let coordinator = ListingCoordinator::default();
        let cancelled = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let first = coordinator
            .subscribe(key("/repo"), {
                let cancelled = Arc::clone(&cancelled);
                let gate = Arc::clone(&gate);
                move |token| {
                    Box::pin(async move {
                        tokio::select! {
                            () = token.cancelled() => {
                                cancelled.fetch_add(1, Ordering::Relaxed);
                                Err(timeout_failure())
                            }
                            () = gate.notified() => Ok(value("/repo")),
                        }
                    })
                }
            })
            .await
            .unwrap();
        let second = coordinator
            .subscribe(key("/repo"), |_| Box::pin(async { Ok(value("/repo")) }))
            .await
            .unwrap();
        let (ListingRead::Shared(first), ListingRead::Shared(second)) = (first, second) else {
            panic!("expected shared reads")
        };
        drop(first);
        tokio::task::yield_now().await;
        assert_eq!(cancelled.load(Ordering::Relaxed), 0);
        gate.notify_waiters();
        assert_eq!(
            second
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap(),
            value("/repo")
        );
    }

    #[tokio::test]
    async fn all_reader_drop_cancels_shared_work() {
        let coordinator = ListingCoordinator::default();
        let cancelled = Arc::new(AtomicUsize::new(0));
        let subscription = coordinator
            .subscribe(key("/repo"), {
                let cancelled = Arc::clone(&cancelled);
                move |token| {
                    Box::pin(async move {
                        token.cancelled().await;
                        cancelled.fetch_add(1, Ordering::Relaxed);
                        Err(timeout_failure())
                    })
                }
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = subscription else {
            panic!("expected shared read")
        };
        drop(subscription);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(cancelled.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn root_generation_and_invalidation_force_new_work() {
        let coordinator = ListingCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let run = |calls: Arc<AtomicUsize>| {
            move |_| -> ListingFuture {
                calls.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(value("/repo")) })
            }
        };
        for generation in [1, 2] {
            let read = coordinator
                .subscribe(
                    ListingKey {
                        generation,
                        source: "/repo".into(),
                    },
                    run(Arc::clone(&calls)),
                )
                .await
                .unwrap();
            let ListingRead::Shared(subscription) = read else {
                panic!("new root generation must not use the old cache")
            };
            let _ = subscription
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap();
        }
        coordinator.invalidate_all().await;
        let read = coordinator
            .subscribe(
                ListingKey {
                    generation: 2,
                    source: "/repo".into(),
                },
                run(Arc::clone(&calls)),
            )
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = read else {
            panic!("invalidation must clear the cache")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn invalidation_does_not_allow_an_old_operation_to_repopulate_cache() {
        let coordinator = ListingCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let first = coordinator
            .subscribe(key("/repo"), {
                let calls = Arc::clone(&calls);
                let gate = Arc::clone(&gate);
                move |_| {
                    calls.fetch_add(1, Ordering::Relaxed);
                    Box::pin(async move {
                        gate.notified().await;
                        Ok(value("/repo"))
                    })
                }
            })
            .await
            .unwrap();
        coordinator.invalidate_all().await;
        let stale = coordinator
            .subscribe(key("/repo"), |_| Box::pin(async { Ok(value("/repo")) }))
            .await
            .unwrap_err();
        assert_eq!(stale.reason, GitFailureReason::Busy as i32);
        tokio::task::yield_now().await;
        gate.notify_waiters();
        let ListingRead::Shared(subscription) = first else {
            panic!("expected a shared read")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
        let second = coordinator
            .subscribe(key("/repo"), {
                let calls = Arc::clone(&calls);
                move |_| {
                    calls.fetch_add(1, Ordering::Relaxed);
                    Box::pin(async { Ok(value("/repo")) })
                }
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = second else {
            panic!("invalidated work must not be served from cache")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn a_new_reader_does_not_join_cancelled_work() {
        let coordinator = ListingCoordinator::default();
        let first = coordinator
            .subscribe(key("/repo"), |token| {
                Box::pin(async move {
                    token.cancelled().await;
                    Err(timeout_failure())
                })
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = first else {
            panic!("expected a shared read")
        };
        drop(subscription);
        let result = coordinator
            .subscribe(key("/repo"), |_| Box::pin(async { Ok(value("/repo")) }))
            .await;
        assert_eq!(result.unwrap_err().reason, GitFailureReason::Busy as i32);
    }

    #[tokio::test]
    async fn cache_evicts_the_oldest_snapshot_after_sixty_four_entries() {
        let coordinator = ListingCoordinator::default();
        for index in 0..=MAX_SNAPSHOTS {
            let source = format!("/repo-{index}");
            let read = coordinator
                .subscribe(
                    ListingKey {
                        generation: 1,
                        source: source.into(),
                    },
                    |_| Box::pin(async { Ok(value("/repo")) }),
                )
                .await
                .unwrap();
            let ListingRead::Shared(subscription) = read else {
                panic!("a new source must execute once before it is cached")
            };
            let _ = subscription
                .wait_until(Instant::now() + Duration::from_secs(1))
                .await
                .unwrap();
        }

        let oldest = coordinator
            .subscribe(
                ListingKey {
                    generation: 1,
                    source: "/repo-0".into(),
                },
                |_| Box::pin(async { Ok(value("/repo")) }),
            )
            .await
            .unwrap();
        assert!(matches!(oldest, ListingRead::Shared(_)));
        let newest = coordinator
            .subscribe(
                ListingKey {
                    generation: 1,
                    source: format!("/repo-{MAX_SNAPSHOTS}").into(),
                },
                |_| Box::pin(async { Ok(value("/repo")) }),
            )
            .await
            .unwrap();
        assert!(matches!(newest, ListingRead::Cached(_)));
    }

    #[tokio::test]
    async fn late_reader_cannot_extend_the_original_operation_deadline() {
        let coordinator = ListingCoordinator::default();
        let operation_deadline = Instant::now() + Duration::from_millis(50);
        let first = coordinator
            .subscribe(key("/repo"), move |_| {
                Box::pin(async move {
                    tokio::time::sleep_until(tokio::time::Instant::from_std(operation_deadline))
                        .await;
                    Err(timeout_failure())
                })
            })
            .await
            .unwrap();
        let ListingRead::Shared(first) = first else {
            panic!("expected a shared read")
        };
        let late = coordinator
            .subscribe(key("/repo"), |_| Box::pin(async { Ok(value("/repo")) }))
            .await
            .unwrap();
        let ListingRead::Shared(late) = late else {
            panic!("late reader must share the original operation")
        };
        let started = Instant::now();
        let result = late
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap_err();
        assert_eq!(result.reason, GitFailureReason::TimedOut as i32);
        assert!(started.elapsed() < Duration::from_millis(500));
        let result = first
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap_err();
        assert_eq!(result.reason, GitFailureReason::TimedOut as i32);
    }
}
