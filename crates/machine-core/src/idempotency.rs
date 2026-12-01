//! Idempotency cache for Machine mutations.
//!
//! A resend after a dropped connection returns the first result instead of a
//! second effect. The cache is in memory only: after a daemon restart the key is
//! unknown and the outcome is unknown.

use std::{
    collections::HashMap,
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use tokio::sync::{Notify, OnceCell};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkPanicked;

impl std::fmt::Display for WorkPanicked {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("idempotent work panicked")
    }
}

impl std::error::Error for WorkPanicked {}

const MAX_KEYS: usize = 4096;
const MAX_AGE: Duration = Duration::from_secs(600);

#[derive(Debug)]
struct Slot<T> {
    result: OnceCell<Result<T, WorkPanicked>>,
    started: AtomicBool,
    ready: Notify,
}

type CacheSlots<T> = HashMap<String, (Instant, Arc<Slot<T>>)>;

#[derive(Debug)]
pub struct IdempotencyCache<T> {
    slots: Mutex<CacheSlots<T>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CachedOutcome<T> {
    Unknown,
    Pending,
    Completed(Result<T, WorkPanicked>),
}

impl<T> Default for IdempotencyCache<T> {
    fn default() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }
}

impl<T: Clone> IdempotencyCache<T> {
    /// Observe a receipt without allocating, replaying, refreshing, or evicting work.
    pub fn outcome(&self, key: &str) -> CachedOutcome<T> {
        let Ok(slots) = self.slots.lock() else {
            return CachedOutcome::Unknown;
        };
        let Some((started_at, slot)) = slots.get(key) else {
            return CachedOutcome::Unknown;
        };
        let Some(result) = slot.result.get() else {
            return CachedOutcome::Pending;
        };
        if started_at.elapsed() >= MAX_AGE {
            return CachedOutcome::Unknown;
        }
        CachedOutcome::Completed(result.clone())
    }

    /// Runs `work` once per key; a concurrent or later call with the same key
    /// waits for and returns the first result. An empty key is never cached.
    pub async fn run<F, Fut>(&self, key: &str, work: F) -> Result<T, WorkPanicked>
    where
        T: Send + Sync + 'static,
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = T> + Send + 'static,
    {
        if key.is_empty() {
            return Ok(work().await);
        }
        loop {
            if let Some(slot) = self.slot(key) {
                if !slot.started.swap(true, Ordering::AcqRel) {
                    let work_slot = Arc::clone(&slot);
                    drop(tokio::spawn(async move {
                        let work = tokio::spawn(async move { work().await });
                        let result = match work.await {
                            Ok(value) => Ok(value),
                            Err(_) => Err(WorkPanicked),
                        };
                        work_slot.result.set(result).ok();
                        work_slot.ready.notify_waiters();
                    }));
                }
                loop {
                    let notified = slot.ready.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if let Some(result) = slot.result.get() {
                        return result.clone();
                    }
                    notified.await;
                }
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    fn slot(&self, key: &str) -> Option<Arc<Slot<T>>> {
        let now = Instant::now();
        let Ok(mut slots) = self.slots.lock() else {
            return Some(Arc::new(Slot {
                result: OnceCell::new(),
                started: AtomicBool::new(false),
                ready: Notify::new(),
            }));
        };
        slots.retain(|_, (at, slot)| {
            Arc::strong_count(slot) > 1
                || (slot.result.initialized() && now.duration_since(*at) < MAX_AGE)
        });
        if let Some((_, slot)) = slots.get(key) {
            return Some(Arc::clone(slot));
        }
        if slots.len() >= MAX_KEYS {
            let oldest = slots
                .iter()
                .filter(|(_, (_, slot))| Arc::strong_count(slot) == 1)
                .min_by_key(|(_, (at, _))| *at)
                .map(|(key, _)| key.clone());
            let oldest = oldest?;
            slots.remove(&oldest);
        }
        Some(Arc::clone(
            &slots
                .entry(key.to_owned())
                .or_insert_with(|| {
                    (
                        now,
                        Arc::new(Slot {
                            result: OnceCell::new(),
                            started: AtomicBool::new(false),
                            ready: Notify::new(),
                        }),
                    )
                })
                .1,
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    };

    use super::*;

    #[test]
    fn outcome_lookup_does_not_allocate_unknown_keys() {
        let cache = IdempotencyCache::<usize>::default();
        assert_eq!(cache.outcome("missing"), CachedOutcome::Unknown);
        assert_eq!(cache.outcome(""), CachedOutcome::Unknown);
        assert!(cache.slots.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn outcome_lookup_observes_pending_and_completed_work_without_replay() {
        let cache = Arc::new(IdempotencyCache::<usize>::default());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let task_cache = Arc::clone(&cache);
        let task = tokio::spawn(async move {
            task_cache
                .run("operation", move || async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                    42
                })
                .await
        });
        started_rx.await.unwrap();
        let pending = cache.outcome("operation");
        release_tx.send(()).unwrap();
        assert_eq!(task.await.unwrap(), Ok(42));
        assert_eq!(pending, CachedOutcome::Pending);
        assert_eq!(cache.outcome("operation"), CachedOutcome::Completed(Ok(42)));
        assert_eq!(cache.slots.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn expired_outcome_lookup_is_unknown_without_refresh_or_removal() {
        let cache = IdempotencyCache::<usize>::default();
        assert_eq!(cache.run("operation", || async { 7 }).await, Ok(7));
        let expired_at = Instant::now().checked_sub(MAX_AGE).unwrap();
        cache.slots.lock().unwrap().get_mut("operation").unwrap().0 = expired_at;
        assert_eq!(cache.outcome("operation"), CachedOutcome::Unknown);
        let slots = cache.slots.lock().unwrap();
        assert_eq!(slots.len(), 1);
        assert_eq!(slots.get("operation").unwrap().0, expired_at);
    }

    #[tokio::test]
    async fn fresh_cache_does_not_infer_an_earlier_process_outcome() {
        let previous = IdempotencyCache::<usize>::default();
        assert_eq!(previous.run("operation", || async { 7 }).await, Ok(7));
        let restarted = IdempotencyCache::<usize>::default();
        assert_eq!(restarted.outcome("operation"), CachedOutcome::Unknown);
        assert!(restarted.slots.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn panicked_work_returns_error_to_waiter_and_resend() {
        let cache = Arc::new(IdempotencyCache::<usize>::default());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();

        let first_cache = Arc::clone(&cache);
        let first = tokio::spawn(async move {
            first_cache
                .run("panic-key", move || async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                    panic!("expected work panic");
                })
                .await
        });
        started_rx.await.unwrap();

        let waiter_cache = Arc::clone(&cache);
        let waiter =
            tokio::spawn(async move { waiter_cache.run("panic-key", || async { 7 }).await });
        tokio::task::yield_now().await;
        release_tx.send(()).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), first)
                .await
                .unwrap()
                .unwrap(),
            Err(WorkPanicked)
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), waiter)
                .await
                .unwrap()
                .unwrap(),
            Err(WorkPanicked)
        );
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(1),
                cache.run("panic-key", || async { 9 }),
            )
            .await
            .unwrap(),
            Err(WorkPanicked)
        );
    }

    #[tokio::test]
    async fn runs_once_per_key() {
        let cache = IdempotencyCache::<u32>::default();
        let calls = Arc::new(AtomicU32::new(0));
        let first_calls = Arc::clone(&calls);
        assert_eq!(
            cache
                .run("k", move || async move {
                    first_calls.fetch_add(1, Ordering::SeqCst) + 10
                })
                .await,
            Ok(10)
        );
        let replay_calls = Arc::clone(&calls);
        assert_eq!(
            cache
                .run("k", move || async move {
                    replay_calls.fetch_add(1, Ordering::SeqCst) + 10
                })
                .await,
            Ok(10)
        );
        let uncached_calls = Arc::clone(&calls);
        assert_eq!(
            cache
                .run("", move || async move {
                    uncached_calls.fetch_add(1, Ordering::SeqCst) + 10
                })
                .await,
            Ok(11)
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn replays_existing_key_when_cache_is_full() {
        let cache = IdempotencyCache::<usize>::default();
        for index in 0..MAX_KEYS {
            assert_eq!(
                cache
                    .run(&index.to_string(), move || async move { index })
                    .await,
                Ok(index)
            );
        }

        assert_eq!(cache.run("0", || async { MAX_KEYS }).await, Ok(0));
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_cancel_work_for_resend() {
        let cache = Arc::new(IdempotencyCache::<usize>::default());
        let calls = Arc::new(AtomicU32::new(0));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();

        let first_cache = Arc::clone(&cache);
        let first_calls = Arc::clone(&calls);
        let first = tokio::spawn(async move {
            first_cache
                .run("same-key", move || async move {
                    first_calls.fetch_add(1, Ordering::SeqCst);
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                    42
                })
                .await
        });
        started_rx.await.unwrap();
        first.abort();

        let resend_cache = Arc::clone(&cache);
        let resend_calls = Arc::clone(&calls);
        let resend = tokio::spawn(async move {
            resend_cache
                .run("same-key", move || async move {
                    resend_calls.fetch_add(1, Ordering::SeqCst);
                    99
                })
                .await
        });
        release_tx.send(()).unwrap();

        assert_eq!(resend.await.unwrap(), Ok(42));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn bounds_uninitialized_slots_and_reclaims_abandoned_slots() {
        let cache = IdempotencyCache::<usize>::default();
        let mut held = Vec::new();
        for index in 0..MAX_KEYS {
            let slot = Arc::new(Slot {
                result: OnceCell::new(),
                started: AtomicBool::new(false),
                ready: Notify::new(),
            });
            cache
                .slots
                .lock()
                .unwrap()
                .insert(index.to_string(), (Instant::now(), Arc::clone(&slot)));
            held.push(slot);
        }

        assert!(cache.slot("overflow").is_none());
        assert_eq!(cache.slots.lock().unwrap().len(), MAX_KEYS);

        drop(held.pop());
        assert!(cache.slot("overflow").is_some());
        assert_eq!(cache.slots.lock().unwrap().len(), MAX_KEYS);
    }
}
