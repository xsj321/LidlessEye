use std::{collections::BTreeMap, fs, path::Path};

use lidlesseye_ebpf::{k8s::PodIndex, procfs};
use serde_json::{Value, json};

const TOP: usize = 10;
const DETAILED: usize = 2;

fn kib_field(text: &str, field: &str) -> Option<u64> {
    text.lines()
        .find_map(|line| line.strip_prefix(field))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()
        .map(|value| value.saturating_mul(1024))
}

pub fn snapshot(pods: &PodIndex) -> Vec<Value> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut groups = BTreeMap::<(String, String), Vec<(u64, u32)>>::new();
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Some(pod) = procfs::read_cgroup(pid)
            .and_then(|path| procfs::parse_pod_uid(&path))
            .and_then(|uid| pods.lookup(&uid))
        else {
            continue;
        };
        let Ok(status) = fs::read_to_string(entry.path().join("status")) else {
            continue;
        };
        let Some(rss) = kib_field(&status, "VmRSS:") else {
            continue;
        };
        let owner = pod.workload.as_deref().unwrap_or(&pod.name);
        groups
            .entry((format!("{}/{owner}", pod.namespace), pod.name))
            .or_default()
            .push((rss, pid));
    }
    let at = lidlesseye::core::now_ns();
    groups.into_iter().map(|((workload, pod), mut rows)| {
        rows.sort_unstable_by(|a, b| b.cmp(a));
        let omitted = rows.len().saturating_sub(TOP);
        let processes: Vec<_> = rows.into_iter().take(TOP).enumerate().map(|(index, (rss, pid))| {
            let path = Path::new("/proc").join(pid.to_string());
            let smaps = (index < DETAILED).then(|| fs::read_to_string(path.join("smaps_rollup")).ok()).flatten();
            let field = |key| smaps.as_deref().and_then(|text| kib_field(text, key));
            json!({
                "pid": pid,
                "comm": procfs::read_comm(pid).unwrap_or_default(),
                "executable": fs::read_link(path.join("exe")).ok().and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned())).unwrap_or_default(),
                "rss_bytes": rss,
                "pss_bytes": field("Pss:"),
                "private_dirty_bytes": field("Private_Dirty:"),
                "swap_bytes": field("Swap:"),
            })
        }).collect();
        json!({ "workload": workload, "pod": pod, "at_ns": at, "processes": processes, "omitted": omitted })
    }).collect()
}
