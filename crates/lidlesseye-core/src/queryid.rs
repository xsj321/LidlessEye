//! Identifiers for in-flight reads.
//!
//! DuckDB's interrupt handle addresses a *connection*, not a query, and every
//! reader in the pool holds one connection. So "stop the answer nobody wants"
//! needs something finer than a pool-wide interrupt: an id that follows one
//! request from the moment it enters the store until its slot is released.
//!
//! The id lives in a thread-local because a read is one blocking call: the
//! request thread hands `scan` a slot, `scan` runs to completion on that same
//! thread, and nothing else ever runs there in the meantime. That makes the
//! thread-local exact — no id can leak onto another request's read.

use std::cell::Cell;
use std::collections::HashSet;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// 0 means "no query": the store treats it as a caller that must not be
/// interrupted, which keeps an un-tagged read (a maintenance pass, a test)
/// safe by default.
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Queries somebody asked to stop.
///
/// An interrupt reaches a *running* DuckDB call. A displaced query that is still
/// queued for a read slot has no call to interrupt yet, so it would wake up and
/// scan a window nobody wants — the exact memory the supersede path exists to
/// reclaim. Recording the id here closes that window: the read checks it once,
/// on the way in, and gives up.
static CANCELLED: Mutex<Option<HashSet<u64>>> = Mutex::new(None);

thread_local! {
    static CURRENT: Cell<u64> = const { Cell::new(0) };
}

/// Take the next id. Ids are unique per process and never reused, so a stale
/// interrupt cannot land on a query that inherited the number.
pub fn next() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// The id of the read running on this thread, or 0 outside one.
pub fn current() -> u64 {
    CURRENT.with(|cell| cell.get())
}

/// Run `body` as query `id`.
///
/// Restores the previous value rather than clearing it: a read that calls into
/// another read (a query helper that scans twice) must keep the same id, or the
/// second scan would look unattributable and become uninterruptible.
pub fn scope<T>(id: u64, body: impl FnOnce() -> T) -> T {
    let previous = CURRENT.with(|cell| cell.replace(id));
    let out = body();
    CURRENT.with(|cell| cell.set(previous));
    // The query is over; a cancellation that arrives from now on is for nobody.
    clear(id);
    out
}

/// Mark `id` as no longer wanted.
pub fn cancel(id: u64) {
    if id == 0 {
        return;
    }
    if let Ok(mut cancelled) = CANCELLED.lock() {
        cancelled.get_or_insert_with(HashSet::new).insert(id);
    }
}

/// Whether `id` was cancelled. Removes the mark: a query asks once.
pub fn take_cancelled(id: u64) -> bool {
    if id == 0 {
        return false;
    }
    match CANCELLED.lock() {
        Ok(mut cancelled) => cancelled.as_mut().is_some_and(|set| set.remove(&id)),
        Err(_) => false,
    }
}

fn clear(id: u64) {
    if let Ok(mut cancelled) = CANCELLED.lock() {
        if let Some(set) = cancelled.as_mut() {
            set.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_and_scoped() {
        let a = next();
        let b = next();
        assert_ne!(a, b);
        assert_eq!(current(), 0);
        scope(a, || {
            assert_eq!(current(), a);
            // A nested read keeps the outer id instead of clearing it.
            scope(a, || assert_eq!(current(), a));
            assert_eq!(current(), a);
        });
        assert_eq!(current(), 0);
    }

    #[test]
    fn a_cancelled_query_is_reported_once() {
        let id = next();
        cancel(id);
        assert!(take_cancelled(id));
        // Consumed: the next read of the same id must not see it again.
        assert!(!take_cancelled(id));
        // Finishing clears a mark that arrived too late to matter.
        cancel(id);
        scope(id, || {});
        assert!(!take_cancelled(id));
    }
}
