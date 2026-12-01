//! Shared, bounded worktree inventory coordination.

use crate::failure;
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
use tokio::sync::{Mutex, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

pub const SNAPSHOT_TTL: Duration = Duration::from_secs(5);
pub const MAX_SNAPSHOTS: usize = 64;
pub const MAX_ACTIVE_LISTINGS: usize = 2;

#[cfg(test)]
use std::sync::atomic::AtomicU64;

#[cfg(test)]
struct TestBlockingControl {
    delay_ms: AtomicU64,
    started: AtomicU64,
    cancellation: Arc<tokio::sync::Notify>,
}

#[cfg(test)]
impl Default for TestBlockingControl {
    fn default() -> Self {
        Self {
            delay_ms: AtomicU64::new(0),
            started: AtomicU64::new(0),
            cancellation: Arc::new(tokio::sync::Notify::new()),
        }
    }
}

#[cfg(test)]
impl TestBlockingControl {
    fn set_delay(&self, delay: Option<Duration>) {
        self.started.store(0, Ordering::Release);
        self.delay_ms.store(
            delay.map_or(0, |value| {
                value.as_millis().min(u128::from(u64::MAX)) as u64
            }),
            Ordering::Release,
        );
    }

    fn started(&self) -> bool {
        self.started.load(Ordering::Acquire) > 0
    }

    fn started_count(&self) -> u64 {
        self.started.load(Ordering::Acquire)
    }

    fn apply(&self) {
        let delay = self.delay_ms.load(Ordering::Acquire);
        if delay == 0 {
            return;
        }
        self.started.fetch_add(1, Ordering::Release);
        std::thread::sleep(Duration::from_millis(delay));
    }
}

#[derive(Clone, Debug)]
pub struct ListingSnapshot {
    pub(crate) value: Worktrees,
    pub(crate) expires: Instant,
}

type ListingResult = Result<ListingSnapshot, GitFailure>;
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

    fn try_add_subscriber(&self) -> bool {
        let mut current = self.subscribers.load(Ordering::Acquire);
        loop {
            if current == 0 || self.cancellation.is_cancelled() {
                return false;
            }
            match self.subscribers.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(updated) => current = updated,
            }
        }
    }

    fn remove_subscriber(&self) {
        if self.subscribers.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.cancellation.cancel();
        }
    }
}

#[derive(Debug)]
pub struct ListingSubscription {
    shared: Arc<SharedListing>,
}

impl ListingSubscription {
    pub async fn wait_until(self, deadline: Instant) -> Result<Worktrees, GitFailure> {
        let result = tokio::time::timeout(
            deadline.saturating_duration_since(Instant::now()),
            self.shared.wait(),
        )
        .await;
        match result {
            Ok(Ok(snapshot)) => Ok(snapshot.value),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(timeout_failure()),
        }
    }
}

impl Drop for ListingSubscription {
    fn drop(&mut self) {
        self.shared.remove_subscriber();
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

#[derive(Clone)]
pub struct ListingCoordinator {
    state: Arc<Mutex<CoordinatorState>>,
    // Admitted listings retain their own filesystem capacity. Incoming root
    // checks must not displace a listing that already started Git.
    blocking: Arc<Semaphore>,
    // Root resolution precedes listing-key admission and never starts Git.
    root_blocking: Arc<Semaphore>,
    #[cfg(test)]
    blocking_test: Arc<TestBlockingControl>,
}

impl Default for ListingCoordinator {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(CoordinatorState::default())),
            blocking: Arc::new(Semaphore::new(MAX_ACTIVE_LISTINGS)),
            root_blocking: Arc::new(Semaphore::new(MAX_ACTIVE_LISTINGS)),
            #[cfg(test)]
            blocking_test: Arc::new(TestBlockingControl::default()),
        }
    }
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
            if state
                .generation
                .is_some_and(|current| key.generation < current)
            {
                return Err(busy_failure());
            }
            Self::prepare_generation(&mut state, key.generation);
            Self::expire_cache(&mut state);

            if let Some(cached) = state.cache.get(&key) {
                ListingRead::Cached(cached.value.clone())
            } else if let Some(shared) = state.in_flight.get(&key) {
                if shared.epoch != state.epoch || !shared.try_add_subscriber() {
                    return Err(busy_failure());
                }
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
            let operation_shared = Arc::clone(&shared);
            tokio::spawn(async move {
                let result = match tokio::spawn(async move {
                    operation(operation_shared.cancellation.clone()).await
                })
                .await
                {
                    Ok(result) => result,
                    Err(_) => Err(failure(GitFailureReason::GitFailed, "")),
                };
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

    pub async fn run_blocking<F, R>(
        &self,
        deadline: Instant,
        cancellation: &CancellationToken,
        work: F,
    ) -> Result<R, GitFailure>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        self.run_on_pool(Arc::clone(&self.blocking), deadline, cancellation, work)
            .await
    }

    pub async fn run_root_blocking<F, R>(&self, deadline: Instant, work: F) -> Result<R, GitFailure>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        self.run_on_pool(
            Arc::clone(&self.root_blocking),
            deadline,
            &CancellationToken::new(),
            work,
        )
        .await
    }

    async fn run_on_pool<F, R>(
        &self,
        pool: Arc<Semaphore>,
        deadline: Instant,
        cancellation: &CancellationToken,
        work: F,
    ) -> Result<R, GitFailure>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        enum Completion<T> {
            Finished(Result<Option<T>, GitFailure>),
            Cancelled,
        }
        let permit = pool.try_acquire_owned().map_err(|_| busy_failure())?;
        if cancellation.is_cancelled() || Instant::now() >= deadline {
            return Err(timeout_failure());
        }
        #[cfg(test)]
        let blocking_test = Arc::clone(&self.blocking_test);
        let worker_cancellation = cancellation.clone();
        let mut operation = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if worker_cancellation.is_cancelled() || Instant::now() >= deadline {
                return None;
            }
            #[cfg(test)]
            blocking_test.apply();
            if worker_cancellation.is_cancelled() || Instant::now() >= deadline {
                return None;
            }
            Some(work())
        });
        let completion = tokio::select! {
            result = &mut operation => Completion::Finished(
                result.map_err(|_| failure(GitFailureReason::GitFailed, "")),
            ),
            () = cancellation.cancelled() => Completion::Cancelled,
            () = tokio::time::sleep(deadline.saturating_duration_since(Instant::now())) => {
                Completion::Cancelled
            }
        };
        match completion {
            Completion::Finished(result) => {
                let Some(result) = result? else {
                    return Err(timeout_failure());
                };
                if cancellation.is_cancelled() || Instant::now() >= deadline {
                    return Err(timeout_failure());
                }
                Ok(result)
            }
            Completion::Cancelled => {
                #[cfg(test)]
                self.blocking_test.cancellation.notify_one();
                let _ = operation.await;
                Err(timeout_failure())
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn set_test_blocking_delay(&self, delay: Option<Duration>) {
        self.blocking_test.set_delay(delay);
    }

    #[cfg(test)]
    pub(crate) fn test_blocking_started(&self) -> bool {
        self.blocking_test.started()
    }

    #[cfg(test)]
    pub(crate) fn test_blocking_started_count(&self) -> u64 {
        self.blocking_test.started_count()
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

    fn insert_cache(state: &mut CoordinatorState, key: ListingKey, snapshot: ListingSnapshot) {
        state.cache.insert(
            key.clone(),
            CachedListing {
                value: snapshot.value,
                expires: snapshot.expires,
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
                canonical_path: path.into(),
                ..Worktree::default()
            }],
            main_root: path.into(),
            observed_at: None,
            expires_at: None,
            complete: true,
        }
    }

    fn snapshot(value: Worktrees) -> ListingSnapshot {
        ListingSnapshot {
            value,
            expires: Instant::now() + SNAPSHOT_TTL,
        }
    }

    fn snapshot_value(path: &str) -> ListingSnapshot {
        snapshot(value(path))
    }

    fn release_blocking_gate(gate: &Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>) {
        let (released, wake) = &**gate;
        *released.lock().unwrap() = true;
        wake.notify_one();
    }

    fn blocking_gate_work(
        gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        started: Arc<tokio::sync::Notify>,
    ) -> impl FnOnce() + Send + 'static {
        move || {
            started.notify_one();
            let (released, wake) = &*gate;
            let mut released = released.lock().unwrap();
            while !*released {
                released = wake.wait(released).unwrap();
            }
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
                    Box::pin(async { Ok(snapshot_value("/repo")) })
                }
            })
            .await
            .unwrap();
        let second = coordinator
            .subscribe(key("/repo"), {
                let calls = Arc::clone(&calls);
                move |_| {
                    calls.fetch_add(1, Ordering::Relaxed);
                    Box::pin(async { Ok(snapshot_value("/repo")) })
                }
            })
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
                        Ok(snapshot_value("/one"))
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
                        Ok(snapshot_value("/two"))
                    })
                }
            })
            .await
            .unwrap();
        let error = coordinator
            .subscribe(key("/three"), |_| {
                Box::pin(async { Ok(snapshot_value("/three")) })
            })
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
                Box::pin(async { Ok(snapshot_value("/repo")) })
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
                            () = gate.notified() => Ok(snapshot_value("/repo")),
                        }
                    })
                }
            })
            .await
            .unwrap();
        let second = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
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
    async fn cancelled_listing_retains_its_key_until_blocking_work_settles() {
        let coordinator = ListingCoordinator::default();
        let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let worker_started = Arc::new(tokio::sync::Notify::new());
        let cancellation_observed = Arc::clone(&coordinator.blocking_test.cancellation);
        let first = coordinator
            .subscribe(key("/repo"), {
                let coordinator = coordinator.clone();
                let gate = Arc::clone(&gate);
                let worker_started = Arc::clone(&worker_started);
                move |token| {
                    let gate = Arc::clone(&gate);
                    let worker_started = Arc::clone(&worker_started);
                    Box::pin(async move {
                        coordinator
                            .run_blocking(
                                Instant::now() + Duration::from_secs(1),
                                &token,
                                blocking_gate_work(gate, worker_started),
                            )
                            .await
                            .map(|()| snapshot_value("/repo"))
                    })
                }
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = first else {
            panic!("expected a shared read")
        };
        let shared = Arc::clone(&subscription.shared);
        let worker_ready =
            tokio::time::timeout(Duration::from_secs(1), worker_started.notified()).await;
        if worker_ready.is_err() {
            release_blocking_gate(&gate);
        }
        assert!(worker_ready.is_ok());
        drop(subscription);
        let cancellation_ready =
            tokio::time::timeout(Duration::from_secs(1), cancellation_observed.notified()).await;
        if cancellation_ready.is_err() {
            release_blocking_gate(&gate);
        }

        let immediate = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
            .await;
        let immediate_reason = match immediate {
            Err(error) => Some(error.reason),
            Ok(ListingRead::Shared(subscription)) => {
                drop(subscription);
                None
            }
            Ok(ListingRead::Cached(_)) => None,
        };

        release_blocking_gate(&gate);
        assert_eq!(
            shared.wait().await.unwrap_err().reason,
            GitFailureReason::TimedOut as i32
        );
        assert!(cancellation_ready.is_ok());
        assert_eq!(immediate_reason, Some(GitFailureReason::Busy as i32));

        let next = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = next else {
            panic!("settled blocking work must release the listing key")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn root_checks_do_not_displace_admitted_listing_stages() {
        let coordinator = ListingCoordinator::default();
        coordinator.set_test_blocking_delay(Some(Duration::from_millis(100)));
        let first_token = CancellationToken::new();
        let second_token = CancellationToken::new();
        let first = {
            let coordinator = coordinator.clone();
            let token = first_token.clone();
            tokio::spawn(async move {
                coordinator
                    .run_blocking(Instant::now() + Duration::from_secs(1), &token, || ())
                    .await
            })
        };
        let second = {
            let coordinator = coordinator.clone();
            let token = second_token.clone();
            tokio::spawn(async move {
                coordinator
                    .run_blocking(Instant::now() + Duration::from_secs(1), &token, || ())
                    .await
            })
        };
        for _ in 0..100 {
            if coordinator.test_blocking_started_count() >= 2 {
                break;
            }
            sleep(Duration::from_millis(1)).await;
        }
        let root_first = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move {
                coordinator
                    .run_root_blocking(Instant::now() + Duration::from_secs(1), || ())
                    .await
            })
        };
        let root_second = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move {
                coordinator
                    .run_root_blocking(Instant::now() + Duration::from_secs(1), || ())
                    .await
            })
        };

        assert!(first.await.unwrap().is_ok());
        assert!(second.await.unwrap().is_ok());
        assert!(root_first.await.unwrap().is_ok());
        assert!(root_second.await.unwrap().is_ok());
        coordinator.set_test_blocking_delay(None);
    }

    #[tokio::test]
    async fn expired_root_work_retains_permits_until_blocking_work_settles() {
        let coordinator = ListingCoordinator::default();
        coordinator.set_test_blocking_delay(Some(Duration::from_millis(500)));
        let deadline = Instant::now() + Duration::from_millis(200);
        let first = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move { coordinator.run_root_blocking(deadline, || ()).await })
        };
        let second = {
            let coordinator = coordinator.clone();
            tokio::spawn(async move { coordinator.run_root_blocking(deadline, || ()).await })
        };
        for _ in 0..100 {
            if coordinator.test_blocking_started_count() >= 2 {
                break;
            }
            sleep(Duration::from_millis(1)).await;
        }
        assert!(coordinator.test_blocking_started_count() >= 2);
        sleep(Duration::from_millis(250)).await;

        let mut first = first;
        let mut second = second;
        assert!(
            tokio::time::timeout(Duration::from_millis(1), &mut first)
                .await
                .is_err()
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(1), &mut second)
                .await
                .is_err()
        );

        let blocked = coordinator
            .run_root_blocking(Instant::now() + Duration::from_secs(1), || ())
            .await;
        assert_eq!(blocked.unwrap_err().reason, GitFailureReason::Busy as i32);
        coordinator.set_test_blocking_delay(None);
        assert_eq!(
            first.await.unwrap().unwrap_err().reason,
            GitFailureReason::TimedOut as i32
        );
        assert_eq!(
            second.await.unwrap().unwrap_err().reason,
            GitFailureReason::TimedOut as i32
        );
    }

    #[tokio::test]
    async fn cancellation_during_blocking_stage_skips_work_dispatch() {
        let coordinator = ListingCoordinator::default();
        coordinator.set_test_blocking_delay(Some(Duration::from_millis(100)));
        let token = CancellationToken::new();
        let dispatched = Arc::new(AtomicUsize::new(0));
        let work_dispatched = Arc::clone(&dispatched);
        let worker = {
            let coordinator = coordinator.clone();
            let token = token.clone();
            tokio::spawn(async move {
                coordinator
                    .run_blocking(Instant::now() + Duration::from_secs(1), &token, move || {
                        work_dispatched.fetch_add(1, Ordering::Relaxed);
                    })
                    .await
            })
        };
        for _ in 0..100 {
            if coordinator.test_blocking_started() {
                break;
            }
            sleep(Duration::from_millis(1)).await;
        }
        token.cancel();
        assert_eq!(
            worker.await.unwrap().unwrap_err().reason,
            GitFailureReason::TimedOut as i32
        );
        sleep(Duration::from_millis(120)).await;
        assert_eq!(dispatched.load(Ordering::Relaxed), 0);
        coordinator.set_test_blocking_delay(None);
    }

    #[tokio::test]
    async fn root_generation_and_invalidation_force_new_work() {
        let coordinator = ListingCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let run = |calls: Arc<AtomicUsize>| {
            move |_| -> ListingFuture {
                calls.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(snapshot_value("/repo")) })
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
    async fn stale_generation_cannot_rollback_the_coordinator() {
        let coordinator = ListingCoordinator::default();
        let gate = Arc::new(tokio::sync::Notify::new());
        let current = coordinator
            .subscribe(
                ListingKey {
                    generation: 2,
                    source: "/repo".into(),
                },
                {
                    let gate = Arc::clone(&gate);
                    move |_| {
                        Box::pin(async move {
                            gate.notified().await;
                            Ok(snapshot_value("/repo"))
                        })
                    }
                },
            )
            .await
            .unwrap();
        let stale = coordinator
            .subscribe(
                ListingKey {
                    generation: 1,
                    source: "/repo".into(),
                },
                |_| Box::pin(async { Ok(snapshot_value("/repo")) }),
            )
            .await;
        assert_eq!(stale.unwrap_err().reason, GitFailureReason::Busy as i32);

        let duplicate = coordinator
            .subscribe(
                ListingKey {
                    generation: 2,
                    source: "/repo".into(),
                },
                |_| Box::pin(async { Ok(snapshot_value("/repo")) }),
            )
            .await
            .unwrap();
        let (ListingRead::Shared(current), ListingRead::Shared(duplicate)) = (current, duplicate)
        else {
            panic!("the current generation must retain its shared operation")
        };
        gate.notify_one();
        let _ = current
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
        let _ = duplicate
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn expired_observation_is_not_reused_from_cache() {
        let coordinator = ListingCoordinator::default();
        let first = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async {
                    let mut value = value("/repo");
                    value.expires_at = Some(prost_types::Timestamp {
                        seconds: 0,
                        nanos: 0,
                    });
                    Ok(ListingSnapshot {
                        value,
                        expires: Instant::now().checked_sub(Duration::from_secs(1)).unwrap(),
                    })
                })
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = first else {
            panic!("expected a shared read")
        };
        let _ = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap();

        let second = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
            .await
            .unwrap();
        assert!(matches!(second, ListingRead::Shared(_)));
    }

    #[tokio::test]
    async fn panicking_listing_finishes_and_releases_its_key() {
        let coordinator = ListingCoordinator::default();
        let first = coordinator
            .subscribe(key("/panic"), |_| {
                Box::pin(async {
                    panic!("synthetic listing panic");
                    #[allow(unreachable_code)]
                    Ok(snapshot_value("/panic"))
                })
            })
            .await
            .unwrap();
        let ListingRead::Shared(subscription) = first else {
            panic!("expected a shared read")
        };
        let error = subscription
            .wait_until(Instant::now() + Duration::from_secs(1))
            .await
            .unwrap_err();
        assert_eq!(error.reason, GitFailureReason::GitFailed as i32);

        let next = coordinator
            .subscribe(key("/panic"), |_| {
                Box::pin(async { Ok(snapshot_value("/panic")) })
            })
            .await
            .unwrap();
        assert!(matches!(next, ListingRead::Shared(_)));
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
                        Ok(snapshot_value("/repo"))
                    })
                }
            })
            .await
            .unwrap();
        coordinator.invalidate_all().await;
        let stale = coordinator
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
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
                    Box::pin(async { Ok(snapshot_value("/repo")) })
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
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
            .await;
        assert_eq!(result.unwrap_err().reason, GitFailureReason::Busy as i32);
    }

    #[test]
    fn zero_subscribers_cannot_be_resurrected_before_cancellation_signal() {
        let shared = SharedListing::new(0);
        shared.subscribers.store(0, Ordering::Release);

        assert!(!shared.try_add_subscriber());
        assert_eq!(shared.subscribers.load(Ordering::Acquire), 0);
        assert!(!shared.cancellation.is_cancelled());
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
                    |_| Box::pin(async { Ok(snapshot_value("/repo")) }),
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
                |_| Box::pin(async { Ok(snapshot_value("/repo")) }),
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
                |_| Box::pin(async { Ok(snapshot_value("/repo")) }),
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
            .subscribe(key("/repo"), |_| {
                Box::pin(async { Ok(snapshot_value("/repo")) })
            })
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
