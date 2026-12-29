//! The eBPF collector: loads the programs, samples the machine and turns the
//! kernel-side aggregates into [`Report`]s once per flush interval.
//!
//! ## Sampling model
//!
//! * **on-CPU** — one software perf event per CPU (`PERF_COUNT_SW_CPU_CLOCK`)
//!   fires `frequency_hz` times per second. Each hit captures the user and
//!   kernel stack of whatever is running and bumps a counter keyed by
//!   `(tgid, user_stack, kernel_stack)`. A count is worth `1s / frequency_hz`
//!   of CPU time, which is how the counter is turned into nanoseconds.
//! * **off-CPU** — `kprobe:schedule` records "this task is about to block"
//!   together with the blocking stack; `kprobe:finish_task_switch` finds the
//!   state of the task that just resumed and adds `now - started` nanoseconds
//!   to that stack. Tasks blocked for less than a millisecond are ignored.
//!
//! Both aggregations happen entirely inside the kernel; user space only reads
//! the maps once per flush interval, so the per-sample cost stays constant no
//! matter how fast samples arrive.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use aya::Ebpf;
use aya::maps::{HashMap as AyaHashMap, MapData, StackTraceMap};
use aya::programs::perf_event::{PerfEventConfig, PerfEventScope, SamplePolicy, SoftwareEvent};
use aya::programs::{KProbe, PerfEvent};
use lidlesseye_core::model::{Frame, ProfileType, Report, ReportBuilder};
use lidlesseye_core::now_ns;
use tracing::{debug, info, warn};

use crate::UnknownReasons;
use crate::goheap::GoHeap;
use crate::procfs;
use crate::symbolizer::FrameResolver;

// From the source tree, not `OUT_DIR`: see the note in `conntrack.rs`. A build
// script that rewrites its output without changing a `.rs` file does not force
// cargo to recompile the crate, so an `OUT_DIR` path can embed stale bytes.
const BPF_OBJECT: &[u8] = include_bytes!("../bpf/profile.bpf.o");

pub(crate) fn bpf_object() -> &'static [u8] {
    BPF_OBJECT
}
const INVALID_STACK_ID: u32 = u32::MAX;

/// Smallest heap that gets a series of its own: 256 KiB, or 256 objects.
///
/// Below that a profile describes an implementation detail rather than memory
/// use, and a node running three hundred processes would otherwise publish a
/// series per process per metric per flush for heaps nobody will look at.
#[allow(dead_code)]
const ALLOC_REPORT_BYTES_FLOOR: u64 = 256 * 1024;
#[allow(dead_code)]
const ALLOC_REPORT_OBJECTS_FLOOR: u64 = 256;

/// Collector configuration.
#[derive(Debug, Clone)]
pub struct CollectorConfig {
    /// Service name attached to every report. When `None`, the process name
    /// (`/proc/<pid>/comm`) is used, which gives one series per process.
    pub service_name: Option<String>,
    /// Extra labels attached to every report.
    pub labels: BTreeMap<String, String>,
    /// Per-CPU sampling frequency.
    pub frequency_hz: u64,
    /// How often the kernel maps are drained into reports.
    pub flush_interval: Duration,
    /// Collect on-CPU profiles.
    pub collect_cpu: bool,
    /// Collect off-CPU (blocked) profiles.
    pub collect_off_cpu: bool,
    /// Collect Go heap profiles by reading the runtime's own bucket chain.
    ///
    /// This is not a sampler of ours: the runtime already samples allocations
    /// (`MemProfileRate`, 512 KiB by default) and keeps the result in
    /// `runtime.mbuckets`. Reading that chain costs one pass per interval and no
    /// instrumentation of the target at all, but it needs `/proc/<pid>/mem`,
    /// i.e. `CAP_SYS_PTRACE`. Processes that cannot be read are counted, not
    /// guessed at.
    pub collect_heap: bool,
    /// The workloads whose Go heap should be read, as `namespace/workload`.
    ///
    /// Empty means none. The agent polls this from the server, so an operator
    /// can switch one workload on without restarting anything; the collector
    /// re-reads it on every flush.
    pub go_heap_workloads: Arc<parking_lot::RwLock<HashMap<String, bool>>>,
    /// Process ids to ignore.
    pub exclude_pids: Vec<u32>,
    /// Ignore the collector's own process so that the profiler never profiles
    /// itself. Turn this off when the workload lives in the same process as the
    /// collector (tests, single-process embedded use).
    pub exclude_self: bool,
    /// Derive `k8s_*` labels from the cgroup path of each process.
    pub enrich_kubernetes_labels: bool,
    /// Pod metadata, when something is able to fill it.
    ///
    /// The cgroup path only carries the pod *UID*; naming the series after the
    /// pod's workload needs the API. Whoever can reach it hands the collector a
    /// snapshot through [`crate::k8s::PodIndex`]; leaving this `None` (the
    /// default) keeps the process-name behaviour and is what happens outside a
    /// cluster.
    pub pods: Option<Arc<crate::k8s::PodIndex>>,
    /// Add a `node` label with the host name.
    pub node_label: bool,
}

impl Default for CollectorConfig {
    fn default() -> Self {
        CollectorConfig {
            service_name: None,
            labels: BTreeMap::new(),
            frequency_hz: 99,
            flush_interval: Duration::from_secs(10),
            collect_cpu: true,
            collect_off_cpu: true,
            collect_heap: true,
            go_heap_workloads: Arc::new(parking_lot::RwLock::new(HashMap::new())),
            // Empty means nothing is switched on, which is the safe default:
            // no heap is read until someone asks for it on the service map.
            exclude_pids: Vec::new(),
            exclude_self: true,
            enrich_kubernetes_labels: true,
            pods: None,
            node_label: true,
        }
    }
}

impl CollectorConfig {
    /// Validate the configuration, returning a human readable error.
    pub fn validate(&self) -> Result<(), String> {
        if self.frequency_hz == 0 || self.frequency_hz > 10_000 {
            return Err(format!(
                "frequency_hz must be between 1 and 10000 (got {})",
                self.frequency_hz
            ));
        }
        if self.flush_interval < Duration::from_millis(100) {
            return Err("flush_interval must be at least 100ms".to_string());
        }
        if self.flush_interval > Duration::from_secs(3600) {
            return Err("flush_interval must be at most 1h".to_string());
        }
        if !self.collect_cpu && !self.collect_off_cpu && !self.collect_heap {
            return Err(
                "at least one of collect_cpu / collect_off_cpu / collect_heap must be enabled"
                    .to_string(),
            );
        }
        if let Some(name) = &self.service_name
            && (name.trim().is_empty() || name.len() > 256)
        {
            return Err("service_name must be 1-256 characters".to_string());
        }
        Ok(())
    }
}

/// Live counters, safe to read from another thread.
#[derive(Debug, Default)]
pub struct CollectorStats {
    pub cpu_records: AtomicU64,
    pub offcpu_records: AtomicU64,
    pub reports: AtomicU64,
    pub symbol_failures: AtomicU64,
    pub symbol_frames: AtomicU64,
    pub symbol_inlined: AtomicU64,
    pub symbol_go: AtomicU64,
    pub symbol_jit: AtomicU64,
    /// Frames named through the module cache's own ELF symbol table.
    pub symbol_module: AtomicU64,
    /// Mappings no route could open, cumulative.
    pub symbol_module_failed: AtomicU64,
    pub symbol_unknown: Mutex<UnknownReasons>,
    /// Records dropped because the process no longer exists, cumulatively.
    pub skipped: AtomicU64,
    /// Records whose pid is not visible in the agent's PID namespace. Always
    /// zero when the agent shares the host's PID namespace; non-zero means the
    /// agent is confined to its own and the samples of other containers are
    /// lost.
    pub unattributed: AtomicU64,
    /// Records that were sampled but carried no usable stack at all.
    pub empty_stacks: AtomicU64,
    pub drains: AtomicU64,
    pub errors: AtomicU64,
    /// Heap samples read out of Go processes, cumulative.
    pub heap_samples: AtomicU64,
    /// Reports emitted for those samples, cumulative.
    pub heap_reports: AtomicU64,
    /// Go processes that produced a profile on the last scan.
    pub heap_processes: AtomicU64,
    /// Processes whose memory could not be read, cumulative (missing
    /// `CAP_SYS_PTRACE` shows up here).
    pub heap_unreadable: AtomicU64,
    /// Processes that turned allocation sampling off (`MemProfileRate = 0`).
    pub heap_disabled: AtomicU64,
    /// `(workload, reason)` -> count of processes this scan could not read.
    /// A workload switched on for the Go heap whose binary has no symbol table
    /// produces no data at all, and the operator has to be told why.
    pub heap_rejected: std::sync::Mutex<std::collections::BTreeMap<(String, String), u64>>,
    /// Workloads that produced heap data on the last scan. A rejection for a
    /// workload that is also producing data is a partial success: the switch
    /// works for the processes it can read, and calling that degraded would
    /// paint a working reader red.
    /// `(profile service name, switch name)` for each workload that produced
    /// heap data. Both are needed: the profiles are filed under the first and
    /// the switch under the second, and they are not the same string.
    pub heap_read: std::sync::Mutex<std::collections::BTreeSet<(String, String)>>,
    /// Go workloads found on the last flush, keyed by `namespace/workload`:
    /// `(detected, attached)`. `detected` counts Go processes, `attached` how
    /// many of them produced heap data this flush. Detection does not depend on
    /// a reader switch, which is what lets the Memory page list a Go workload
    /// before anyone has switched its heap reader on.
    pub go_workloads: std::sync::Mutex<std::collections::BTreeMap<String, (u64, u64)>>,
    /// Buckets that failed validation, cumulative.
    pub heap_invalid: AtomicU64,
}

// Not `Copy`: it carries a per-workload breakdown, and cloning it once per
// scrape is cheaper than keeping the breakdown out of the type.
#[derive(Debug, Clone, Default)]
pub struct StatsSnapshot {
    pub cpu_records: u64,
    pub offcpu_records: u64,
    pub reports: u64,
    /// Addresses that produced no symbol name, of every reason. This used to
    /// count only hard failures, which read as "0" on a machine where half the
    /// frames were `[unknown]`; it now counts what a user would call a failure.
    pub symbol_failures: u64,
    /// Frames that carry a real symbol name.
    pub symbol_frames: u64,
    /// Frames recovered from DWARF inline information alone. A leaf that only
    /// exists as an inlined copy shows up here.
    pub symbol_inlined: u64,
    /// Frames named through a Go `.gopclntab`, i.e. stripped Go binaries that
    /// no ELF symbolizer could have resolved.
    pub symbol_go: u64,
    /// Frames named through a JIT runtime's perf map.
    pub symbol_jit: u64,
    /// Frames named from an ELF symbol table the primary symbolizer could not
    /// reach, because the file is only visible through `/proc/<pid>/root`.
    pub symbol_module: u64,
    /// Mappings whose binary could not be opened by any route. Non-zero means
    /// the agent cannot see the files it is profiling, which is the usual
    /// reason a node full of containers reports `[unknown]`.
    pub symbol_module_failures: u64,
    /// Unresolved addresses, split by cause.
    pub symbol_unknown: UnknownReasons,
    /// Samples discarded because the process was gone before it could be
    /// symbolized. Not a symbol failure — a data loss that cannot be undone.
    pub symbol_skipped: u64,
    /// Samples whose pid is not visible in the agent's PID namespace.
    pub unattributed: u64,
    /// Samples that carried no usable stack.
    pub empty_stacks: u64,
    pub drains: u64,
    pub errors: u64,
    pub heap_samples: u64,
    pub heap_reports: u64,
    pub heap_processes: u64,
    pub heap_unreadable: u64,
    pub heap_disabled: u64,
    /// Per-workload rejections: `(workload, reason, count)`.
    pub heap_rejected: Vec<(String, String, u64)>,
    pub heap_invalid: u64,
}

/// Every name a heap report is filed under.
///
/// Two names matter and they are not the same string: the service map and the
/// switch use `namespace/workload`, while the Memory page joins coverage rows on
/// the service name the profiles are reported under. A capability report filed
/// under only one of them reads as "unknown" on the page that used the other,
/// which looks like a broken reader rather than a naming mismatch.
fn heap_name(group: &GroupKey) -> String {
    match (
        group.labels.get("k8s_namespace"),
        group.labels.get("k8s_workload"),
    ) {
        (Some(namespace), Some(workload)) => format!("{namespace}/{workload}"),
        _ => group.service.clone(),
    }
}

/// Whether one switch entry names this heap group.
///
/// The allow list carries `namespace/workload` as the service map names the
/// node, which is not always the service name a profile is reported under (a
/// DaemonSet such as node-exporter appears on the map as
/// `kube-prometheus-stack-prometheus-node-exporter` while its profiles are
/// grouped under `node-profiles`). Comparing the last path segment plus both
/// label spellings accepts either form.
fn switch_matches(entry: &str, group: &GroupKey) -> bool {
    let name = entry.rsplit('/').next().unwrap_or(entry);
    let namespace = entry.rsplit_once('/').map(|(ns, _)| ns);
    name == group.service
        || group
            .labels
            .get("k8s_workload")
            .is_some_and(|workload| workload == name)
        || (namespace.is_some_and(|ns| group.labels.get("k8s_namespace").is_some_and(|v| v == ns))
            && group
                .labels
                .get("k8s_workload")
                .is_some_and(|workload| workload == name))
}

fn switch_wanted(entries: &[String], group: &GroupKey) -> bool {
    entries.iter().any(|entry| switch_matches(entry, group))
}

#[cfg(test)]
mod switch_tests {
    use super::*;

    fn group(service: &str, namespace: Option<&str>, workload: Option<&str>) -> GroupKey {
        let mut labels = BTreeMap::new();
        if let Some(namespace) = namespace {
            labels.insert("k8s_namespace".to_string(), namespace.to_string());
        }
        if let Some(workload) = workload {
            labels.insert("k8s_workload".to_string(), workload.to_string());
        }
        GroupKey {
            service: service.to_string(),
            labels,
        }
    }

    #[test]
    fn a_switch_entry_names_the_map_node_or_the_service() {
        // The service map says `kube-system/prometheus-node-exporter`, while
        // the DaemonSet's profiles are filed under `node-profiles`.
        let daemonset = group(
            "node-profiles",
            Some("kube-system"),
            Some("prometheus-node-exporter"),
        );
        assert!(switch_wanted(
            &["kube-system/prometheus-node-exporter".to_string()],
            &daemonset
        ));
        assert!(switch_wanted(&["node-profiles".to_string()], &daemonset));
    }

    #[test]
    fn a_switch_entry_for_another_workload_does_not_match() {
        let checkout = group("checkout", Some("shop"), Some("checkout"));
        assert!(!switch_wanted(&["shop/cart".to_string()], &checkout));
        assert!(!switch_wanted(&["other".to_string()], &checkout));
    }
}

/// A cheap, owned view of the live counters.
///
/// [`CollectorHandle::stats`] needs the handle, which owns the collector
/// thread; a task that reports progress while collection continues needs its
/// own `'static` view instead.
#[derive(Clone)]
pub struct StatsWatcher {
    stats: Arc<CollectorStats>,
}

impl StatsWatcher {
    /// `(workload, reason, processes)` for the latest heap scan.
    ///
    /// A reason of `stripped` means the image has no symbol table, so the
    /// operator's switch cannot ever deliver for it; anything else is a
    /// per-scan condition that may clear on its own.
    /// Workloads that produced heap data on the latest scan, as
    /// `(profile service name, switch name)`.
    ///
    /// A workload can be here and in [`StatsWatcher::heap_rejected`] at the
    /// same time: some of its processes are readable and some are not.
    pub fn heap_read(&self) -> Vec<(String, String)> {
        self.stats
            .heap_read
            .lock()
            .map(|guard| guard.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn heap_rejected(&self) -> Vec<(String, String, u64)> {
        self.stats
            .heap_rejected
            .lock()
            .map(|guard| {
                guard
                    .iter()
                    .map(|((workload, reason), count)| (workload.clone(), reason.clone(), *count))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Go workloads found on the latest flush: `(switch name, detected pids,
    /// pids whose heap was read)`.
    pub fn go_workloads(&self) -> Vec<(String, u64, u64)> {
        self.stats
            .go_workloads
            .lock()
            .map(|guard| {
                guard
                    .iter()
                    .map(|(workload, (detected, attached))| {
                        (workload.clone(), *detected, *attached)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Handle to a running collector. Dropping it stops the collector.
pub struct CollectorHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    stats: Arc<CollectorStats>,
}

impl CollectorHandle {
    /// Ask the collector to stop and wait for it to detach its eBPF programs.
    pub fn stop(mut self) {
        self.shutdown();
    }

    /// Stop the collector and return the counters after any active flush ends.
    pub fn stop_and_stats(mut self) -> StatsSnapshot {
        self.shutdown();
        self.stats()
    }

    /// A `'static` view of the counters, for a task that reports while the
    /// collector keeps running.
    pub fn watcher(&self) -> StatsWatcher {
        StatsWatcher {
            stats: self.stats.clone(),
        }
    }

    pub fn stats(&self) -> StatsSnapshot {
        StatsSnapshot {
            cpu_records: self.stats.cpu_records.load(Ordering::Relaxed),
            offcpu_records: self.stats.offcpu_records.load(Ordering::Relaxed),
            reports: self.stats.reports.load(Ordering::Relaxed),
            symbol_failures: self.stats.symbol_failures.load(Ordering::Relaxed),
            symbol_frames: self.stats.symbol_frames.load(Ordering::Relaxed),
            symbol_inlined: self.stats.symbol_inlined.load(Ordering::Relaxed),
            symbol_go: self.stats.symbol_go.load(Ordering::Relaxed),
            symbol_jit: self.stats.symbol_jit.load(Ordering::Relaxed),
            symbol_module: self.stats.symbol_module.load(Ordering::Relaxed),
            symbol_module_failures: self.stats.symbol_module_failed.load(Ordering::Relaxed),
            symbol_unknown: *self
                .stats
                .symbol_unknown
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            symbol_skipped: self.stats.skipped.load(Ordering::Relaxed),
            unattributed: self.stats.unattributed.load(Ordering::Relaxed),
            empty_stacks: self.stats.empty_stacks.load(Ordering::Relaxed),
            drains: self.stats.drains.load(Ordering::Relaxed),
            errors: self.stats.errors.load(Ordering::Relaxed),
            heap_samples: self.stats.heap_samples.load(Ordering::Relaxed),
            heap_reports: self.stats.heap_reports.load(Ordering::Relaxed),
            heap_processes: self.stats.heap_processes.load(Ordering::Relaxed),
            heap_unreadable: self.stats.heap_unreadable.load(Ordering::Relaxed),
            heap_disabled: self.stats.heap_disabled.load(Ordering::Relaxed),
            heap_rejected: self
                .stats
                .heap_rejected
                .lock()
                .map(|guard| {
                    guard
                        .iter()
                        .map(|((workload, reason), count)| {
                            (workload.clone(), reason.clone(), *count)
                        })
                        .collect()
                })
                .unwrap_or_default(),
            heap_invalid: self.stats.heap_invalid.load(Ordering::Relaxed),
        }
    }

    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for CollectorHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Start collecting. `on_report` is invoked from the collector thread once per
/// flush interval, for every `(service, labels, profile type)` combination that
/// saw samples.
///
/// Returns an error when the process is not privileged enough to load eBPF
/// programs, or when the kernel rejects the programs.
pub fn start<F>(config: CollectorConfig, on_report: F) -> Result<CollectorHandle, String>
where
    F: Fn(Report) + Send + 'static,
{
    config.validate()?;
    if !procfs::is_privileged() {
        return Err(
            "the eBPF collector must run as root (or with CAP_BPF + CAP_PERFMON + CAP_SYS_ADMIN)"
                .to_string(),
        );
    }
    if let Some(paranoid) = procfs::perf_event_paranoid()
        && paranoid > 2
    {
        warn!(
            perf_event_paranoid = paranoid,
            "perf_event_paranoid is very restrictive; sampling may fail"
        );
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stats = Arc::new(CollectorStats::default());
    let thread_stop = stop.clone();
    let thread_stats = stats.clone();

    let handle = thread::Builder::new()
        .name("lidlesseye-ebpf".to_string())
        .spawn(move || {
            if let Err(err) = run(config, on_report, thread_stop, thread_stats.clone()) {
                thread_stats.errors.fetch_add(1, Ordering::Relaxed);
                warn!(error = %err, "collector stopped with an error");
            }
        })
        .map_err(|err| format!("failed to spawn collector thread: {err}"))?;

    Ok(CollectorHandle {
        stop,
        thread: Some(handle),
        stats,
    })
}

/// A key as laid out in the eBPF maps. Keep in sync with `bpf/profile.bpf.c`.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
struct StackKey {
    tgid: u32,
    user_stack: u32,
    kernel_stack: u32,
    pad: u32,
}

// SAFETY: `StackKey` is `#[repr(C)]`, has no padding (four `u32` fields) and
// contains no pointers, so it is plain old data.
unsafe impl aya::Pod for StackKey {}

#[derive(Debug, Clone)]
struct RawRecord {
    tgid: u32,
    user_stack: u32,
    kernel_stack: u32,
    value: u64,
}

fn run<F>(
    config: CollectorConfig,
    on_report: F,
    stop: Arc<AtomicBool>,
    stats: Arc<CollectorStats>,
) -> Result<(), String>
where
    F: Fn(Report),
{
    if !procfs::raise_memlock_limit() {
        debug!("could not raise RLIMIT_MEMLOCK, relying on the kernel's default");
    }

    // Tell the programs which PID namespace `/proc` shows, so that the pid
    // they report is one this process can read. A pod with `hostPID: true`
    // shares the node's namespace, which is an ancestor of every other pod's:
    // that is what makes one agent able to profile the whole node.
    let ns_inum = procfs::pid_namespace_inum().unwrap_or(0);
    if ns_inum == 0 {
        warn!(
            "could not read /proc/self/ns/pid; reporting pids from the initial PID namespace, \
             which /proc may not list"
        );
    } else {
        info!(
            pid_namespace = ns_inum,
            "identifying samples by the pid in this PID namespace"
        );
    }
    let mut loader = aya::EbpfLoader::new();
    // `must_exist = false` so that an object built without `agent_ns_inum`
    // still loads (the programs then report initial-namespace pids).
    loader.override_global("agent_ns_inum", &ns_inum, false);
    let mut ebpf = loader
        .load(BPF_OBJECT)
        .map_err(|err| format!("failed to load eBPF: {err}"))?;
    let cpus = procfs::online_cpus();
    info!(
        cpus = cpus.len(),
        frequency_hz = config.frequency_hz,
        "eBPF programs loaded"
    );

    let mut cpu_events = 0usize;
    if config.collect_cpu {
        let program: &mut PerfEvent = ebpf
            .program_mut("lidlesseye_cpu")
            .ok_or_else(|| "eBPF object is missing the `lidlesseye_cpu` program".to_string())?
            .try_into()
            .map_err(|err| format!("`lidlesseye_cpu` is not a perf event program: {err}"))?;
        program
            .load()
            .map_err(|err| format!("failed to load `lidlesseye_cpu`: {err}"))?;

        for &cpu in &cpus {
            match program.attach(
                PerfEventConfig::Software(SoftwareEvent::CpuClock),
                PerfEventScope::AllProcessesOneCpu { cpu },
                SamplePolicy::Frequency(config.frequency_hz),
                true,
            ) {
                Ok(_) => cpu_events += 1,
                Err(err) => warn!(cpu, error = %err, "failed to attach CPU sampler"),
            }
        }
        if cpu_events == 0 {
            return Err("could not attach the CPU sampler to any CPU".to_string());
        }
    }

    let mut offcpu_attached = false;
    if config.collect_off_cpu {
        let start = attach_kprobe(&mut ebpf, "lidlesseye_offcpu_start", &["schedule"]);
        let end = start.and_then(|_| {
            attach_kprobe(
                &mut ebpf,
                "lidlesseye_offcpu_end",
                &[
                    "finish_task_switch",
                    "finish_task_switch.isra.0",
                    "finish_task_switch.constprop.0",
                ],
            )
        });
        offcpu_attached = start.is_some() && end.is_some();
        if !offcpu_attached {
            warn!("could not attach off-CPU probes; continuing with on-CPU only");
        }
    }

    // The perf-event and kprobe programs are the sampled half; the two memory
    // readers do not need them, and running memory-only is a supported setup
    // (it is how a memory question is asked without the sampler's overhead).
    if cpu_events == 0 && !offcpu_attached && !config.collect_heap {
        return Err("no eBPF program could be attached".to_string());
    }

    let mut resolver = FrameResolver::new();
    // Heap state lives across flushes: the deltas are differences of cumulative
    // bucket counters, so the previous scan is part of the next one's answer.
    let mut heap = GoHeap::new();
    let mut last_flush = now_ns();
    let mut ticker = Instant::now();

    while !stop.load(Ordering::Relaxed) {
        // Sleep in short slices so that `stop()` returns promptly.
        let sleep_for = config
            .flush_interval
            .saturating_sub(ticker.elapsed())
            .min(Duration::from_millis(200));
        if sleep_for > Duration::from_millis(1) {
            thread::sleep(sleep_for);
        }
        if ticker.elapsed() < config.flush_interval {
            continue;
        }
        ticker = Instant::now();

        let now = now_ns();
        match flush(
            &mut ebpf,
            &mut resolver,
            &mut heap,
            &config,
            last_flush,
            now,
            offcpu_attached,
            &stats,
            &on_report,
        ) {
            Ok(()) => {
                stats.drains.fetch_add(1, Ordering::Relaxed);
            }
            Err(err) => {
                stats.errors.fetch_add(1, Ordering::Relaxed);
                warn!(error = %err, "flush failed");
            }
        }
        last_flush = now;
    }

    info!("collector stopping, detaching eBPF programs");
    Ok(())
}

/// Load `program` once and attach it to the first symbol that exists on this
/// kernel. Returns the symbol that worked, or `None`.
///
/// Symbol names move around between kernel versions and compiler settings
/// (`finish_task_switch` becomes `finish_task_switch.isra.0` once GCC decides
/// to clone it), so every candidate has to be tried. Loading is separate from
/// attaching because aya rejects a second `load()` on a program that is
/// already loaded — the very thing that used to make the fallback list fail.
fn attach_kprobe(ebpf: &mut Ebpf, program: &str, symbols: &[&'static str]) -> Option<&'static str> {
    let probe: &mut KProbe = match ebpf.program_mut(program) {
        Some(raw) => match raw.try_into() {
            Ok(probe) => probe,
            Err(err) => {
                debug!(program, error = %err, "not a kprobe program");
                return None;
            }
        },
        None => {
            debug!(program, "program missing from the eBPF object");
            return None;
        }
    };
    if let Err(err) = probe.load() {
        debug!(program, error = %err, "could not load kprobe");
        return None;
    }

    let mut last_error = String::new();
    for symbol in symbols {
        match probe.attach(symbol, 0) {
            Ok(_) => {
                debug!(program, symbol, "attached kprobe");
                return Some(symbol);
            }
            Err(err) => last_error = format!("{symbol}: {err}"),
        }
    }
    debug!(program, error = %last_error, "no candidate symbol could be attached");
    None
}

#[allow(clippy::too_many_arguments)]
fn flush<F>(
    ebpf: &mut Ebpf,
    resolver: &mut FrameResolver,
    heap: &mut GoHeap,
    config: &CollectorConfig,
    start_ns: u64,
    end_ns: u64,
    offcpu_enabled: bool,
    stats: &CollectorStats,
    on_report: &F,
) -> Result<(), String>
where
    F: Fn(Report),
{
    resolver.report_diagnostics();
    let mut cpu_records = drain_map(ebpf, "cpu_counts")?;
    let mut offcpu_records = if offcpu_enabled {
        drain_map(ebpf, "offcpu_totals")?
    } else {
        Vec::new()
    };

    let mut excluded: HashSet<u32> = config.exclude_pids.iter().copied().collect();
    if config.exclude_self {
        excluded.insert(std::process::id());
    }
    let unattributed = cpu_records
        .iter()
        .chain(offcpu_records.iter())
        .filter(|record| record.tgid == 0)
        .count() as u64;
    stats
        .unattributed
        .fetch_add(unattributed, Ordering::Relaxed);
    cpu_records.retain(|r| !excluded.contains(&r.tgid) && r.tgid != 0);
    offcpu_records.retain(|r| !excluded.contains(&r.tgid) && r.tgid != 0);

    if cpu_records.is_empty() && offcpu_records.is_empty() && !config.collect_heap {
        return Ok(());
    }
    stats
        .cpu_records
        .fetch_add(cpu_records.len() as u64, Ordering::Relaxed);
    stats
        .offcpu_records
        .fetch_add(offcpu_records.len() as u64, Ordering::Relaxed);

    // ---- stacks ---------------------------------------------------------
    let mut needed: Vec<u32> = Vec::new();
    for record in cpu_records.iter().chain(offcpu_records.iter()) {
        if record.user_stack != INVALID_STACK_ID {
            needed.push(record.user_stack);
        }
        if record.kernel_stack != INVALID_STACK_ID {
            needed.push(record.kernel_stack);
        }
    }
    needed.sort_unstable();
    needed.dedup();

    let mut stack_ips: HashMap<u32, Vec<u64>> = HashMap::with_capacity(needed.len());
    {
        let stacks = StackTraceMap::try_from(
            ebpf.map("stacks")
                .ok_or_else(|| "missing `stacks` map".to_string())?,
        )
        .map_err(|err| format!("`stacks` is not a stack trace map: {err}"))?;
        for id in needed {
            match stacks.get(&id, 0) {
                Ok(trace) => {
                    let ips: Vec<u64> = trace.frames().iter().map(|f| f.ip).collect();
                    if !ips.is_empty() {
                        stack_ips.insert(id, ips);
                    }
                }
                Err(_) => {
                    // The entry was evicted between reading the counters and
                    // reading the stack; the sample is simply dropped.
                }
            }
        }
    }

    let period_ns = 1_000_000_000u64 / config.frequency_hz.max(1);
    let mut cpu_builders: HashMap<GroupKey, ReportBuilder> = HashMap::new();
    let mut offcpu_builders: HashMap<GroupKey, ReportBuilder> = HashMap::new();
    // A process that is gone cannot be symbolized at all, so its records are
    // skipped instead of being stored as a wall of `[unknown]` frames.
    let mut groups: HashMap<u32, Option<GroupKey>> = HashMap::new();
    let mut skipped = 0u64;
    let mut empty = 0u64;

    for (records, builders, factor) in [
        (&cpu_records, &mut cpu_builders, period_ns),
        (&offcpu_records, &mut offcpu_builders, 1u64),
    ] {
        for record in records.iter() {
            let group = groups
                .entry(record.tgid)
                .or_insert_with(|| resolve_group(config, record.tgid))
                .clone();
            let Some(group) = group else {
                skipped += 1;
                continue;
            };

            let mut frames: Vec<Frame> = Vec::new();
            if record.kernel_stack != INVALID_STACK_ID
                && let Some(ips) = stack_ips.get(&record.kernel_stack)
            {
                frames.extend(resolver.resolve_kernel(ips));
            }
            if record.user_stack != INVALID_STACK_ID
                && let Some(ips) = stack_ips.get(&record.user_stack)
            {
                frames.extend(resolver.resolve_user(record.tgid, ips));
            }
            if frames.is_empty() {
                empty += 1;
                continue;
            }

            let builder = builders.entry(group.clone()).or_insert_with(|| {
                ReportBuilder::new(group.service.clone(), ProfileType::cpu(), start_ns, end_ns)
                    .sample_rate_hz(config.frequency_hz as u32)
                    .with_labels(group.labels.clone())
            });
            builder.add_stack(frames, record.value.saturating_mul(factor));
        }
    }

    let mut emitted = 0usize;
    for (_group, builder) in cpu_builders {
        if builder.is_empty() {
            continue;
        }
        let mut report = builder.finish();
        report.profile_type = ProfileType::cpu();
        emit(on_report, report, stats, &mut emitted);
    }
    for (_group, builder) in offcpu_builders {
        if builder.is_empty() {
            continue;
        }
        let mut report = builder.finish();
        report.profile_type = ProfileType::off_cpu();
        emit(on_report, report, stats, &mut emitted);
    }
    // Both loops skip records for the same two reasons, so the totals go in
    // once: a record whose process is gone, and one that resolved to no frame
    // at all. The counters are what tell an operator that a reader is running
    // but delivering little.
    stats.skipped.fetch_add(skipped, Ordering::Relaxed);
    stats.empty_stacks.fetch_add(empty, Ordering::Relaxed);

    // ---- Go heaps ---------------------------------------------------------
    //
    // A separate pass, with nothing in common with the perf-event path: no
    // sample to attribute, no kernel counter to drain. Each Go process already
    // keeps its own heap profile, and this reads it.
    let mut heap_alive: Vec<u32> = Vec::new();
    // The allow list is the switch: an operator turns one workload on from the
    // service map, and only then does this pass read any heap at all. Reading
    // a heap stops that process's scheduler for a few milliseconds, so an
    // empty list has to mean "do nothing", not "do it for everyone".
    let heap_requested: Vec<String> = {
        let guard = config.go_heap_workloads.read();
        guard.keys().cloned().collect()
    };
    if config.collect_heap && !heap_requested.is_empty() {
        let mut skip: Vec<u32> = config.exclude_pids.clone();
        if config.exclude_self {
            skip.push(std::process::id());
        }
        // Only workloads with the switch on are worth a scheduler pause; the
        // rest of the pass would read and discard them.
        let keep = |tgid: u32| {
            resolve_group(config, tgid).is_some_and(|group| switch_wanted(&heap_requested, &group))
        };
        let records = heap.scan(&skip, &mut heap_alive, &keep);
        stats
            .heap_samples
            .fetch_add(records.len() as u64, Ordering::Relaxed);
        stats
            .heap_processes
            .store(heap_alive.len() as u64, Ordering::Relaxed);
        stats
            .heap_unreadable
            .store(heap.unreadable, Ordering::Relaxed);
        stats.heap_disabled.store(heap.disabled, Ordering::Relaxed);
        stats
            .heap_invalid
            .store(heap.invalid_buckets, Ordering::Relaxed);
        if !heap.skipped.is_empty() {
            debug!(skipped = ?heap.skipped, "Go heap targets left out");
        }
        // Workloads that produced data this scan. Read before the rejections
        // are attributed so that one workload can appear in both, and the
        // reporter can then say "partly" rather than "broken".
        {
            let mut read = stats.heap_read.lock();
            if let Ok(read) = read.as_mut() {
                read.clear();
                for tgid in &heap_alive {
                    if let Some(group) = resolve_group(config, *tgid) {
                        read.insert((group.service.clone(), heap_name(&group)));
                    }
                }
            }
        }
        // Attribute the rejections to a workload, so a switch that is on but
        // delivers nothing can say which image is at fault instead of only
        // counting pids in a debug line.
        {
            let mut guard = stats.heap_rejected.lock();
            if let Ok(rejected) = guard.as_mut() {
                // The map describes the current scan, not history: a workload
                // that starts working again must stop being reported, so it is
                // cleared even when this scan rejected nothing.
                rejected.clear();
                for (tgid, reason) in &heap.rejected {
                    let Some(group) = resolve_group(config, *tgid) else {
                        continue;
                    };
                    // Filed once, under the name the switch uses. Filing
                    // twice would make one workload look like two to the
                    // coverage count, which is a worse lie than a naming
                    // mismatch; the reader page matches either form instead.
                    *rejected
                        .entry((heap_name(&group), reason.to_string()))
                        .or_default() += 1;
                }
            }
        }

        let mut builders: HashMap<(GroupKey, String), ReportBuilder> = HashMap::new();
        for record in &records {
            let Some(group) = resolve_group(config, record.tgid) else {
                debug!(tgid = record.tgid, "Go heap sample has no group");
                continue;
            };
            // Kept as a defensive check: the scan filter above already applies
            // the same rule, but a sample can still be attributed to a group
            // that the switch names differently.
            if !switch_wanted(&heap_requested, &group) {
                debug!(
                    tgid = record.tgid,
                    service = %group.service,
                    workload = group.labels.get("k8s_workload").map(String::as_str).unwrap_or(""),
                    requested = ?heap_requested,
                    "Go heap sample is not switched on"
                );
                continue;
            }
            let frames = resolver.resolve_user(record.tgid, &record.stack);
            if frames.is_empty() {
                debug!(
                    tgid = record.tgid,
                    service = %group.service,
                    ips = record.stack.len(),
                    "Go heap sample has no resolvable frames"
                );
                continue;
            }
            let metrics: Vec<(&'static str, u64)> = vec![
                (ProfileType::ALLOC_SPACE, record.alloc_bytes),
                (ProfileType::INUSE_SPACE, record.inuse_bytes),
            ];
            for (name, value) in metrics {
                if value == 0 {
                    continue;
                }
                let builder = builders
                    .entry((group.clone(), name.to_string()))
                    .or_insert_with(|| {
                        ReportBuilder::new(
                            group.service.clone(),
                            ProfileType::new(name),
                            start_ns,
                            end_ns,
                        )
                        // `with_labels` *replaces* the label set, so it has
                        // to come first or it wipes the ones above.
                        .with_labels(group.labels.clone())
                        // Which reader produced this: a runtime's own sampler
                        // and an allocator uprobe do not cover the same memory,
                        // and the UI must not add them together.
                        .label("profile_source", "go-runtime")
                        .label("sampling", "runtime")
                        // The runtime reports what the process has allocated since
                        // it started, not what happened inside this window. Without
                        // this the same profile type would be summed as if it were
                        // a delta and a long-lived process would report terabytes.
                        .label("temporality", "cumulative")
                        // The same label the allocator path writes, so a
                        // selector on `runtime` covers both readers instead of
                        // silently matching only half the memory series.
                        .label("runtime", "go")
                    });
                builder.add_stack(frames.clone(), value);
            }
        }
        for ((_group, name), builder) in builders {
            if builder.is_empty() {
                continue;
            }
            let mut report = builder.finish();
            report.profile_type = ProfileType::new(name);
            stats.heap_reports.fetch_add(1, Ordering::Relaxed);
            emit(on_report, report, stats, &mut emitted);
        }
    }

    // Detection is separate from reading. A Go process is worth listing even
    // when nobody has switched its heap reader on yet: the switch lives on a row
    // the Memory page would otherwise never show. This stops before touching
    // memory, so it costs a symbol lookup per binary rather than a scheduler
    // stall inside the target.
    if config.collect_heap {
        let mut skip: Vec<u32> = config.exclude_pids.clone();
        if config.exclude_self {
            skip.push(std::process::id());
        }
        let detected = heap.detect(&skip);
        if let Ok(mut guard) = stats.go_workloads.lock() {
            guard.clear();
            for tgid in detected {
                let Some(group) = resolve_group(config, tgid) else {
                    continue;
                };
                let entry = guard.entry(heap_name(&group)).or_default();
                entry.0 += 1;
                if heap_alive.contains(&tgid) {
                    entry.1 += 1;
                }
            }
        }
    }

    // The jvm and native readers were removed: neither repaid its cost.

    Ok(())
}

fn emit<F>(on_report: &F, report: Report, stats: &CollectorStats, emitted: &mut usize)
where
    F: Fn(Report),
{
    if report.stacks.is_empty() {
        return;
    }
    stats.reports.fetch_add(1, Ordering::Relaxed);
    *emitted += 1;
    on_report(report);
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GroupKey {
    service: String,
    labels: BTreeMap<String, String>,
}

fn resolve_group(config: &CollectorConfig, tgid: u32) -> Option<GroupKey> {
    let comm = procfs::read_comm(tgid)?;
    let mut labels = config.labels.clone();
    if config.node_label {
        labels
            .entry("node".to_string())
            .or_insert_with(procfs::hostname);
    }

    // The cgroup path gives the pod UID, and the UID gives everything else.
    // Both halves are optional: no cgroup path outside a container, and no pod
    // metadata outside a cluster (or without the RBAC to read it).
    let mut pod = None;
    if config.enrich_kubernetes_labels
        && let Some(cgroup) = procfs::read_cgroup(tgid)
    {
        let from_cgroup = procfs::kubernetes_labels(&cgroup);
        if let (Some(index), Some(uid)) = (config.pods.as_ref(), from_cgroup.get("k8s_pod_uid")) {
            pod = index.lookup(uid);
        }
        for (key, value) in from_cgroup {
            labels.entry(key).or_insert(value);
        }
    }
    if let Some(meta) = &pod {
        labels
            .entry("k8s_namespace".to_string())
            .or_insert_with(|| meta.namespace.clone());
        labels
            .entry("k8s_pod".to_string())
            .or_insert_with(|| meta.name.clone());
        if let Some(workload) = &meta.workload {
            labels
                .entry("k8s_workload".to_string())
                .or_insert_with(|| workload.clone());
        }
        if let Some(kind) = &meta.workload_kind {
            labels
                .entry("k8s_workload_kind".to_string())
                .or_insert_with(|| kind.clone());
        }
    }

    // A pod knows what it is; a bare process only knows which binary it runs.
    let service = config
        .service_name
        .clone()
        .or_else(|| {
            pod.as_ref()
                .and_then(|meta| meta.service_name().map(str::to_string))
        })
        .unwrap_or_else(|| comm.clone());
    if service != comm {
        // The service name hides the binary, so keep the binary addressable.
        labels
            .entry("process_name".to_string())
            .or_insert_with(|| comm.clone());
    }
    Some(GroupKey { service, labels })
}

/// `namespace/workload` for the pod this thread belongs to.
///
/// The same identifier the service map draws a card with, so the switch the
/// user flips on a map node names exactly one entry here. A bare pod has no
/// workload, and it is named by its own pod name instead — that number is still
/// stable for the life of the pod, which is all a switch can promise.
#[allow(dead_code)]
fn workload_key(config: &CollectorConfig, tgid: u32) -> Option<String> {
    if !config.enrich_kubernetes_labels {
        return None;
    }
    let cgroup = procfs::read_cgroup(tgid)?;
    let labels = procfs::kubernetes_labels(&cgroup);
    let uid = labels.get("k8s_pod_uid")?;
    let index = config.pods.as_ref()?;
    let meta = index.lookup(uid)?;
    let name = meta.workload.clone().unwrap_or_else(|| meta.name.clone());
    Some(format!("{}/{}", meta.namespace, name))
}

fn drain_map(ebpf: &mut Ebpf, name: &str) -> Result<Vec<RawRecord>, String> {
    let map = ebpf
        .map_mut(name)
        .ok_or_else(|| format!("missing eBPF map `{name}`"))?;
    let mut map: AyaHashMap<&mut MapData, StackKey, u64> =
        AyaHashMap::try_from(map).map_err(|err| format!("invalid map `{name}`: {err}"))?;

    let keys: Vec<StackKey> = map.keys().filter_map(|key| key.ok()).collect();

    let mut records = Vec::with_capacity(keys.len());
    for key in &keys {
        if let Ok(value) = map.get(key, 0) {
            records.push(RawRecord {
                tgid: key.tgid,
                user_stack: key.user_stack,
                kernel_stack: key.kernel_stack,
                value,
            });
        }
    }
    // Reset the counters. An increment that lands between the read and the
    // delete is lost, which at 99Hz is at most a handful of samples.
    for key in keys {
        let _ = map.remove(&key);
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    /// The off-CPU fallback has to say which stack it captured.
    ///
    /// User and kernel stacks share one id space (`stacks`), and the resolver
    /// is chosen by the slot an id sits in: a kernel stack recorded as
    /// `user_stack` is handed to the user-space symbolizer, which then reports
    /// every `0xffff...` frame as an address in no mapping. The branch only runs
    /// for a task whose user stack the unwinder cannot follow, which a unit test
    /// cannot provoke, so the contract is checked against the source.
    #[test]
    fn the_offcpu_fallback_records_which_stack_it_captured() {
        let source = include_str!("../bpf/profile.bpf.c");
        assert!(
            source.contains("state.kind = STACK_KIND_KERNEL"),
            "the start probe must mark a kernel fallback as such"
        );
        let end = source
            .split("lidlesseye_offcpu_end")
            .nth(1)
            .expect("the end probe is in the source");
        assert!(
            end.contains("key.kernel_stack = stack_id"),
            "a kernel stack has to land in the kernel slot"
        );
        assert!(
            end.contains("key.user_stack = stack_id"),
            "a user stack has to land in the user slot"
        );
    }
}
