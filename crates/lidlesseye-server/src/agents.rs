use std::collections::BTreeMap;
use std::sync::Mutex;

use lidlesseye_core::agent::AgentReport;
use serde::Serialize;

const MAX_REPORTS: usize = 1024;
const RETENTION_NS: u64 = 3_600_000_000_000;
const STALE_NS: u64 = 90_000_000_000;

#[derive(Default)]
pub(crate) struct AgentDiagnostics {
    latest: Mutex<BTreeMap<(String, String), Entry>>,
}

struct Entry {
    received_ns: u64,
    report: AgentReport,
}

#[derive(Serialize)]
struct Snapshot<'a> {
    #[serde(flatten)]
    report: &'a AgentReport,
    last_seen_ns: u64,
    stale: bool,
}

impl AgentDiagnostics {
    pub(crate) fn record(&self, tenant: String, mut report: AgentReport, now: u64) {
        report.probes.truncate(64);
        for probe in &mut report.probes {
            probe.name = probe.name.chars().take(96).collect();
            probe.kind = probe.kind.chars().take(32).collect();
            for text in [&mut probe.detail, &mut probe.error].into_iter().flatten() {
                *text = text.chars().take(384).collect();
            }
        }
        report.version = report.version.chars().take(48).collect();
        report.state = report.state.chars().take(24).collect();
        if let Ok(mut latest) = self.latest.lock() {
            latest.retain(|_, entry| now.saturating_sub(entry.received_ns) <= RETENTION_NS);
            latest.insert(
                (tenant, report.id.clone()),
                Entry {
                    received_ns: now,
                    report,
                },
            );
            if latest.len() > MAX_REPORTS
                && let Some(key) = latest
                    .iter()
                    .min_by_key(|(_, entry)| entry.received_ns)
                    .map(|(key, _)| key.clone())
            {
                latest.remove(&key);
            }
        }
    }

    pub(crate) fn list(&self, tenant: &str, now: u64) -> serde_json::Value {
        let Ok(latest) = self.latest.lock() else {
            return serde_json::json!([]);
        };
        let snapshots: Vec<_> = latest
            .iter()
            .filter_map(|((owner, _), entry)| {
                let age = now.saturating_sub(entry.received_ns);
                (owner == tenant && age <= RETENTION_NS).then_some(Snapshot {
                    report: &entry.report,
                    last_seen_ns: entry.received_ns,
                    stale: age > STALE_NS,
                })
            })
            .collect();
        serde_json::json!(snapshots)
    }
}
