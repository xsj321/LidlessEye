//! Replay protection for profile ingest batches.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use lidlesseye_core::TenantId;
use parking_lot::Mutex;

const CAPACITY: usize = 8192;
const TTL: Duration = Duration::from_secs(30 * 60);

type BatchKey = (TenantId, String);

#[derive(Debug, Default)]
pub struct Dedupe {
    seen: Mutex<Seen>,
}

#[derive(Debug, Default)]
struct Seen {
    at: BTreeMap<BatchKey, Instant>,
    order: VecDeque<BatchKey>,
    pending: BTreeSet<BatchKey>,
}

pub enum Claim {
    Duplicate,
    Pending,
    Acquired(BatchClaim),
}

pub struct BatchClaim {
    dedupe: Arc<Dedupe>,
    key: BatchKey,
}

impl Dedupe {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn claim(self: &Arc<Self>, tenant: &TenantId, id: &str) -> Claim {
        let key = (tenant.clone(), id.to_owned());
        let mut seen = self.seen.lock();
        seen.evict(Instant::now());
        if seen.at.contains_key(&key) {
            return Claim::Duplicate;
        }
        if !seen.pending.insert(key.clone()) {
            return Claim::Pending;
        }
        Claim::Acquired(BatchClaim {
            dedupe: self.clone(),
            key,
        })
    }
}

impl Seen {
    fn evict(&mut self, now: Instant) {
        while let Some(front) = self.order.front() {
            let expired = self
                .at
                .get(front)
                .is_none_or(|at| now.duration_since(*at) > TTL);
            if !expired && self.order.len() <= CAPACITY {
                break;
            }
            self.at.remove(front);
            self.order.pop_front();
        }
    }
}

impl BatchClaim {
    pub fn commit(self) {
        let mut seen = self.dedupe.seen.lock();
        let now = Instant::now();
        seen.at.insert(self.key.clone(), now);
        seen.order.push_back(self.key.clone());
        seen.evict(now);
    }
}

impl Drop for BatchClaim {
    fn drop(&mut self) {
        self.dedupe.seen.lock().pending.remove(&self.key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claims_are_tenant_scoped_and_only_commits_deduplicate() {
        let dedupe = Dedupe::new();
        let tenant = TenantId::default_tenant();
        let Claim::Acquired(claim) = dedupe.claim(&tenant, "a") else {
            panic!("new batch must acquire a claim");
        };
        assert!(matches!(dedupe.claim(&tenant, "a"), Claim::Pending));

        let other = TenantId::parse("other").unwrap();
        claim.commit();
        assert!(matches!(dedupe.claim(&tenant, "a"), Claim::Duplicate));
        assert!(matches!(dedupe.claim(&other, "a"), Claim::Acquired(_)));
        assert!(matches!(dedupe.claim(&other, "a"), Claim::Acquired(_)));
    }

    #[test]
    fn the_oldest_ids_are_forgotten() {
        let dedupe = Dedupe::new();
        let tenant = TenantId::default_tenant();
        for index in 0..(CAPACITY + 10) {
            let Claim::Acquired(claim) = dedupe.claim(&tenant, &format!("id-{index}")) else {
                panic!("new batch must acquire a claim");
            };
            claim.commit();
        }
        assert!(dedupe.seen.lock().at.len() <= CAPACITY);
        assert!(matches!(dedupe.claim(&tenant, "id-0"), Claim::Acquired(_)));
    }
}
