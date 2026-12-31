//! Process-wide status of the collector's owned probe links.
use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};

use lidlesseye_core::agent::{ProbeState, ProbeStatus};

static PROBES: LazyLock<Mutex<BTreeMap<(String, String), ProbeStatus>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

pub fn record(
    kind: &str,
    name: &str,
    state: ProbeState,
    attached: usize,
    detail: Option<String>,
    error: Option<String>,
) {
    let status = ProbeStatus {
        kind: kind.into(),
        name: name.into(),
        state,
        attached,
        detail,
        error,
    };
    if let Ok(mut probes) = PROBES.lock() {
        probes.insert((status.kind.clone(), status.name.clone()), status);
    }
}

pub fn snapshot() -> Vec<ProbeStatus> {
    PROBES
        .lock()
        .map(|probes| probes.values().cloned().collect())
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
pub(crate) fn attach_kprobe(
    ebpf: &mut aya::Ebpf,
    name: &str,
    symbols: &[&'static str],
) -> Option<&'static str> {
    let result = (|| {
        let raw = ebpf
            .program_mut(name)
            .ok_or("program missing from eBPF object".to_owned())?;
        let probe: &mut aya::programs::KProbe = raw
            .try_into()
            .map_err(|err| format!("incorrect program type: {err}"))?;
        probe.load().map_err(|err| format!("load: {err}"))?;
        let mut errors = Vec::new();
        for &symbol in symbols {
            match probe.attach(symbol, 0) {
                Ok(_) => return Ok(symbol),
                Err(err) => errors.push(format!("{symbol}: {err}")),
            }
        }
        Err(errors.join(" | "))
    })();
    match result {
        Ok(target) => {
            record(
                "kprobe",
                name,
                ProbeState::Attached,
                1,
                Some(target.into()),
                None,
            );
            Some(target)
        }
        Err(error) => {
            tracing::debug!(program = name, %error, "kprobe attachment failed");
            record("kprobe", name, ProbeState::Error, 0, None, Some(error));
            None
        }
    }
}
