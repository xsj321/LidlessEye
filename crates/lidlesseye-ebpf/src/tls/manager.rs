//! Discovery-driven lifecycle of the TLS capture probes.
//!
//! The manager owns one loaded TLS eBPF object and a set of active probe
//! attachments. It scans processes on the configured interval, attaches the
//! validated profiles of selected runtimes to the libraries they map, and
//! detaches probes for processes that exited or were re-scanned as no longer
//! matching. Every state it reports is what it actually observed:
//!
//! * a runtime that is detected but has no validated profile is reported as
//!   `Unsupported` and never attached;
//! * a probe that fails to load or attach is reported in `attach_errors`
//!   rather than silently dropped;
//! * ring-buffer loss and read failures come from the kernel counters.
//!
//! The manager is best-effort by design. If the TLS object cannot be loaded
//! the whole subsystem stays idle and [`start`] returns the error; a failure
//! on one library never prevents the others from attaching.

#[cfg(target_os = "linux")]
use std::collections::{BTreeMap, HashMap, HashSet};
#[cfg(target_os = "linux")]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

use crate::tls::capture::TlsConfig;
#[cfg(target_os = "linux")]
use crate::tls::discovery::{self, ImageInfo, ProcessKey, ProcessReport};
#[cfg(target_os = "linux")]
use crate::tls::events;
use crate::tls::events::{Direction, EventStats, EventStatsSnapshot, Runtime, TlsEvent};
use crate::tls::l7::Observation;

/// Why the TLS subsystem could not start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TlsStartError {
    /// The configuration has TLS capture disabled.
    Disabled,
    /// The current platform has no eBPF support.
    UnsupportedPlatform,
    /// The eBPF object could not be loaded by the kernel.
    Load(String),
    /// The TLS object is missing a map or program the manager needs.
    Object(String),
    /// A background thread could not be spawned.
    Thread(String),
}

impl std::fmt::Display for TlsStartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TlsStartError::Disabled => write!(f, "TLS capture is disabled"),
            TlsStartError::UnsupportedPlatform => {
                write!(f, "TLS capture requires Linux eBPF")
            }
            TlsStartError::Load(message) => write!(f, "could not load tls.bpf.o: {message}"),
            TlsStartError::Object(message) => write!(f, "invalid tls.bpf.o: {message}"),
            TlsStartError::Thread(message) => write!(f, "could not spawn TLS thread: {message}"),
        }
    }
}

impl std::error::Error for TlsStartError {}

/// What the manager knows about one runtime, for status reporting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TlsRuntimeInfo {
    pub runtime: Runtime,
    /// Number of probes currently attached for this runtime.
    pub attached_probes: usize,
    /// Number of distinct images a probe is attached to.
    pub attached_images: usize,
    pub detected_processes: usize,
    pub attached_processes: usize,
    /// Last attach error for this runtime, if any.
    pub last_error: Option<String>,
    /// Whether the build has a validated profile for this runtime.
    pub supported: bool,
}

/// A received plaintext event together with the correlation result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TlsRecord {
    pub event: TlsEvent,
    /// Flow key resolved from `/proc` for the event's descriptor, when the
    /// adapter learned one and the socket is a TCP connection.
    pub flow: Option<[u8; 40]>,
    /// Parsed protocol detail, when the payload names a known protocol.
    pub observation: Option<Observation>,
}

impl TlsRecord {
    pub fn direction(&self) -> Direction {
        self.event.direction
    }

    /// The event timestamp in nanoseconds since boot, as the kernel emitted it.
    pub fn timestamp_ns(&self) -> u64 {
        self.event.timestamp_ns
    }
}

/// Handle to a running TLS manager. Dropping it stops the discovery thread
/// and detaches every probe.
pub struct TlsHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    events: Arc<AtomicU64>,
    stats: Arc<EventStats>,
    errors: Arc<Mutex<Vec<String>>>,
    records: Arc<Mutex<Vec<TlsRecord>>>,
    runtimes: Arc<Mutex<Vec<TlsRuntimeInfo>>>,
}

impl TlsHandle {
    /// Total plaintext events received since start.
    pub fn events(&self) -> u64 {
        self.events.load(Ordering::Relaxed)
    }

    /// Point-in-time event counters.
    pub fn stats(&self) -> EventStatsSnapshot {
        self.stats.snapshot()
    }

    /// Attach errors seen so far.
    pub fn errors(&self) -> Vec<String> {
        self.errors
            .lock()
            .map(|errors| errors.clone())
            .unwrap_or_default()
    }

    /// Per-runtime status from the last discovery scan.
    pub fn runtimes(&self) -> Vec<TlsRuntimeInfo> {
        self.runtimes
            .lock()
            .map(|runtimes| runtimes.clone())
            .unwrap_or_default()
    }

    /// Take the records received since the previous call. The queue is bounded
    /// by the capture limits; if the consumer is slow the oldest records are
    /// dropped and counted as dropped events.
    pub fn take_records(&self) -> Vec<TlsRecord> {
        match self.records.lock() {
            Ok(mut records) => std::mem::take(&mut *records),
            Err(_) => Vec::new(),
        }
    }

    /// Whether the discovery thread is still running. A `false` here means
    /// the probe set has been detached, so a consumer should stop polling.
    pub fn is_running(&self) -> bool {
        self.thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }

    /// Stop the discovery thread and wait for it. Probes are detached when the
    /// thread's eBPF object is dropped.
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for TlsHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start the TLS subsystem. Returns [`TlsStartError::Disabled`] when the
/// configuration has capture switched off.
pub fn start(config: TlsConfig) -> Result<TlsHandle, TlsStartError> {
    if !config.enabled {
        return Err(TlsStartError::Disabled);
    }
    platform::start(config)
}

/// Linux eBPF implementation of the manager.
#[cfg(target_os = "linux")]
mod platform {
    use super::*;

    use aya::maps::{PerCpuArray, RingBuf};
    use aya::programs::uprobe::{
        UProbeAttachLocation, UProbeAttachPoint, UProbeLinkId, UProbeScope,
    };
    use aya::programs::{ProgramError, UProbe};
    use aya::{Ebpf, EbpfLoader};

    use crate::tls::profiles::{self, ProbeProfile};

    /// The TLS eBPF object, compiled by `build.rs` from `bpf/tls.bpf.c`.
    static TLS_BPF: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/tls.bpf.o"));

    struct Attachment {
        link: UProbeLinkId,
        program_name: String,
        process: ProcessKey,
        runtime: Runtime,
        image: PathBuf,
    }

    struct Manager {
        ebpf: Ebpf,
        ring: RingBuf<aya::maps::MapData>,
        attachments: Vec<Attachment>,
        /// `(process, runtime, image)` triples that already have a probe
        /// attached. Probes are scoped to one process with
        /// `UProbeScope::OneProcess`: a single all-processes link only covers
        /// one CPU on the legacy perf-event path and can miss traffic that
        /// runs on other CPUs, and a library mapped into several processes is
        /// attached once per process so each one is observed independently.
        attached_images: HashSet<(ProcessKey, Runtime, PathBuf)>,
        /// Processes whose libraries were last attached, to detach when they
        /// exit or stop matching.
        process_images: BTreeMap<ProcessKey, Vec<(Runtime, PathBuf)>>,
        attach_errors: Vec<String>,
        /// Images whose attach failed, with the time of the failure. A
        /// binary that rejected its probes (wrong ABI, stripped symbols, an
        /// old kernel) is not retried on every scan; it is retried after a
        /// backoff so an operator who fixes the host does not wait forever.
        failed_images: HashMap<(ProcessKey, Runtime, PathBuf), (Instant, String)>,
        /// When the user-space capture budget window started and how many
        /// captured bytes it has admitted so far.
        budget: RateBudget,
    }

    /// How long a failed image is left alone before it is tried again.
    const ATTACH_RETRY: Duration = Duration::from_secs(60);

    /// Token bucket for `max_capture_bytes_per_second`.
    struct RateBudget {
        started: Instant,
        bytes: u64,
    }

    impl RateBudget {
        fn new() -> Self {
            RateBudget {
                started: Instant::now(),
                bytes: 0,
            }
        }

        /// Admit `bytes` if the current one-second window has room left.
        fn admit(&mut self, bytes: u64, limit: u64) -> bool {
            if limit == 0 {
                return false;
            }
            let now = Instant::now();
            if now.duration_since(self.started) >= Duration::from_secs(1) {
                self.started = now;
                self.bytes = 0;
            }
            if self.bytes.saturating_add(bytes) > limit {
                return false;
            }
            self.bytes += bytes;
            true
        }
    }

    impl Manager {
        fn load(config: &TlsConfig) -> Result<Self, TlsStartError> {
            let tunables = config.kernel_tunables();
            let mut loader = EbpfLoader::new();
            loader
                .override_global("tls_min_gap_ns", &tunables.min_gap_ns, false)
                .override_global("tls_sample_percent", &tunables.sample_percent, false)
                .override_global("tls_max_payload", &tunables.max_payload, false)
                .override_global("tls_capture_outbound", &tunables.capture_outbound, false)
                .override_global("tls_capture_inbound", &tunables.capture_inbound, false);
            let mut ebpf = loader
                .load(TLS_BPF)
                .map_err(|err| TlsStartError::Load(err.to_string()))?;
            let map = ebpf
                .take_map("tls_events")
                .ok_or_else(|| TlsStartError::Object("missing `tls_events` map".to_string()))?;
            let ring = RingBuf::try_from(map)
                .map_err(|err| TlsStartError::Object(format!("invalid `tls_events` map: {err}")))?;
            Ok(Manager {
                ebpf,
                ring,
                attachments: Vec::new(),
                attached_images: HashSet::new(),
                process_images: BTreeMap::new(),
                attach_errors: Vec::new(),
                failed_images: HashMap::new(),
                budget: RateBudget::new(),
            })
        }

        /// Attach the validated profile of `report`'s selected runtimes to
        /// every image that matches it.
        fn attach_process(&mut self, report: &ProcessReport, config: &TlsConfig) {
            let mut attached_here = Vec::new();
            // `max_probes_per_process` counts the links attached for this
            // process only; each process gets its own links.
            let mut budget = config.limits.max_probes_per_process;
            let now = Instant::now();
            let candidates = discovery::selected(report, &config.probes)
                .into_iter()
                .flat_map(|runtime| discovery::matching_profiles(runtime, arch()));
            for (profile, image) in candidates {
                if budget == 0 {
                    break;
                }
                let key = (profile.runtime, image.path.clone());
                let scoped = (report.key, profile.runtime, image.path.clone());
                if self.attached_images.contains(&scoped) {
                    budget = budget.saturating_sub(profile.probe_count());
                    attached_here.push(key);
                    continue;
                }
                if profile.probe_count() > budget {
                    continue;
                }
                // A failed image is not retried on every scan: remember the
                // failure and try again after the backoff.
                if let Some((failed_at, _)) = self.failed_images.get(&scoped)
                    && now.duration_since(*failed_at) < ATTACH_RETRY
                {
                    continue;
                }
                let Some(pid) = std::num::NonZeroU32::new(report.key.pid) else {
                    continue;
                };
                match self.attach_image(&profile, &image, report.key, pid) {
                    Ok(links) => {
                        self.failed_images.remove(&scoped);
                        self.attached_images.insert(scoped.clone());
                        attached_here.push(key);
                        budget = budget.saturating_sub(links);
                    }
                    Err(err) => {
                        let message =
                            format!("{:?} on {}: {err}", profile.runtime, image.path.display());
                        if self.attach_errors.len() < 32 {
                            self.attach_errors.push(message.clone());
                        }
                        self.failed_images.insert(scoped, (now, message));
                    }
                }
            }
            self.process_images.insert(report.key, attached_here);
        }

        /// Detach a set of links, best effort. Used for rollback when a later
        /// program of the same image fails to attach, and for retiring
        /// attachments whose image is no longer mapped.
        fn detach_links(&mut self, links: Vec<(UProbeLinkId, String)>) {
            for (link, program_name) in links.into_iter().rev() {
                if let Some(raw) = self.ebpf.program_mut(&program_name)
                    && let Ok(probe) = <&mut UProbe>::try_from(raw)
                {
                    let _ = probe.detach(link);
                }
            }
        }

        fn attach_image(
            &mut self,
            profile: &ProbeProfile,
            image: &ImageInfo,
            process: ProcessKey,
            pid: std::num::NonZeroU32,
        ) -> Result<usize, String> {
            let target = image.attach_path.as_path();
            let mut links: Vec<(UProbeLinkId, String)> = Vec::new();
            // One `(symbol, program)` pair per link: entry and return probes
            // for every I/O point, then the entry-only auxiliary probes used
            // for correlation (for example `SSL_set_fd` / `SSL_free`). An
            // optional auxiliary probe is skipped when the image does not
            // export its symbol.
            let mut planned: Vec<(String, String)> = Vec::new();
            for point in &profile.points {
                planned.push((point.symbol.clone(), point.entry_program(profile)));
                if !matches!(profile.runtime, Runtime::Rustls | Runtime::GoTls) {
                    planned.push((point.symbol.clone(), point.exit_program(profile)));
                }
            }
            for auxiliary in &profile.auxiliary {
                if !auxiliary.required
                    && !image
                        .symbols
                        .iter()
                        .any(|exported| exported == &auxiliary.symbol)
                {
                    continue;
                }
                planned.push((auxiliary.symbol.clone(), auxiliary.program.clone()));
            }
            for (symbol, program_name) in planned {
                let Some(raw) = self.ebpf.program_mut(&program_name) else {
                    self.detach_links(links);
                    return Err(format!("program `{program_name}` missing from tls.bpf.o"));
                };
                let probe: &mut UProbe = match raw.try_into() {
                    Ok(probe) => probe,
                    Err(err) => {
                        self.detach_links(links);
                        return Err(format!("program `{program_name}` is not a uprobe: {err}"));
                    }
                };
                match probe.load() {
                    Ok(()) => {}
                    Err(ProgramError::AlreadyLoaded) => {}
                    Err(err) => {
                        self.detach_links(links);
                        return Err(format!("could not load `{program_name}`: {err}"));
                    }
                }
                // Each link is scoped to one process. Pass its /proc PID
                // through the link so correlation uses the same namespace as
                // discovery, even for a workload in a nested PID namespace.
                let point = UProbeAttachPoint {
                    location: image
                        .go_tls_offset
                        .filter(|_| profile.runtime == Runtime::GoTls)
                        .map_or(
                            UProbeAttachLocation::Symbol(&symbol),
                            UProbeAttachLocation::AbsoluteOffset,
                        ),
                    cookie: Some(u64::from(pid.get())),
                };
                match probe.attach([point], target, UProbeScope::OneProcess(pid)) {
                    Ok(link) => links.push((link, program_name)),
                    Err(err) => {
                        self.detach_links(links);
                        return Err(format!("could not attach `{program_name}`: {err}"));
                    }
                }
            }
            let attached = links.len();
            for (link, program_name) in links {
                self.attachments.push(Attachment {
                    link,
                    program_name,
                    process,
                    runtime: profile.runtime,
                    image: image.path.clone(),
                });
            }
            Ok(attached)
        }

        /// Detach attachments belonging to processes that exited or no longer
        /// match any selected runtime, and drop their image bookkeeping when
        /// no process maps the image any more.
        fn detach_gone(&mut self, reports: &[ProcessReport]) {
            let alive: HashSet<ProcessKey> = reports.iter().map(|report| report.key).collect();
            let gone: Vec<ProcessKey> = self
                .process_images
                .keys()
                .filter(|key| !alive.contains(key))
                .copied()
                .collect();
            for key in gone {
                self.process_images.remove(&key);
            }
            // A probe is attached for one process; it is retired when that
            // process exits or stops matching, even when another process maps
            // the same image.
            let mut still_mapped: HashSet<(ProcessKey, Runtime, PathBuf)> = HashSet::new();
            for (process, images) in &self.process_images {
                for (runtime, image) in images {
                    still_mapped.insert((*process, *runtime, image.clone()));
                }
            }
            self.attached_images = still_mapped.clone();
            let mut kept = Vec::with_capacity(self.attachments.len());
            let mut to_detach = Vec::new();
            for attachment in self.attachments.drain(..) {
                if still_mapped.contains(&(
                    attachment.process,
                    attachment.runtime,
                    attachment.image.clone(),
                )) {
                    kept.push(attachment);
                } else {
                    to_detach.push(attachment);
                }
            }
            self.attachments = kept;
            let links = to_detach
                .into_iter()
                .map(|attachment| (attachment.link, attachment.program_name))
                .collect();
            self.detach_links(links);
            // Forget failed-image backoff entries for processes that have
            // exited, so a rebuilt library in a new process is tried
            // immediately. A process that is still alive keeps its backoff
            // entries: its image was never in `still_mapped` (the attach
            // failed), and dropping the entry here would retry a rejected
            // binary on every scan.
            self.failed_images
                .retain(|scoped, _| alive.contains(&scoped.0));
        }

        /// Drain the ring buffer into `records`, updating counters.
        ///
        /// The security policy is applied here, before anything leaves the
        /// manager: captured plaintext is redacted (Authorization headers,
        /// credentials, SQL parameters) and, when `disable_payload_persistence`
        /// is set, the payload bytes are dropped from the record once the
        /// protocol parser has read them. Records are bounded by the
        /// per-second capture budget; events over budget are counted as
        /// dropped rather than silently truncated.
        fn drain(&mut self, records: &mut Vec<TlsRecord>, stats: &EventStats, config: &TlsConfig) {
            while let Some(item) = self.ring.next() {
                match events::decode(&item) {
                    Some(mut event) => {
                        events::account(stats, &event);
                        let bytes = event.payload.len() as u64;
                        if !self
                            .budget
                            .admit(bytes, config.limits.max_capture_bytes_per_second)
                        {
                            stats.dropped_events.fetch_add(1, Ordering::Relaxed);
                            continue;
                        }
                        crate::tls::security::redact_event(&mut event, &config.security);
                        // `event.payload` still holds the captured plaintext
                        // here; `disable_payload_persistence` only drops it
                        // after the protocol bridge has read the sample.
                        let observation = crate::tls::l7::observe(&event);
                        // Resolve the application descriptor to a TCP
                        // five-tuple while the process still owns it. A
                        // runtime that could not learn a descriptor (or a
                        // non-TCP socket) leaves `flow` as `None` instead of
                        // guessing a peer.
                        let flow = if matches!(event.runtime, Runtime::Rustls | Runtime::GoTls) {
                            crate::tls::correlation::unique_tcp_flow(event.pid)
                                .map(|identity| identity.flow_key())
                        } else if event.fd >= 0 {
                            crate::tls::correlation::resolve(event.pid, event.fd)
                                .map(|identity| identity.flow_key())
                        } else {
                            None
                        };
                        if config.security.disable_payload_persistence {
                            event.payload.clear();
                            event.captured_len = 0;
                        }
                        records.push(TlsRecord {
                            event,
                            flow,
                            observation,
                        });
                    }
                    None => {
                        stats.invalid_records.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }

        /// (ring-buffer drops, user-memory read failures) from the kernel.
        fn kernel_counters(&self) -> (u64, u64) {
            let Some(map) = self.ebpf.map("tls_counters") else {
                return (0, 0);
            };
            let Ok(array) = PerCpuArray::<_, KernelCounters>::try_from(map) else {
                return (0, 0);
            };
            let Ok(values) = array.get(&0u32, 0) else {
                return (0, 0);
            };
            let mut drops = 0u64;
            let mut read_failures = 0u64;
            for value in values.iter() {
                drops = drops.saturating_add(value.ringbuf_drops);
                read_failures = read_failures.saturating_add(value.read_failures);
            }
            (drops, read_failures)
        }

        fn runtime_info(
            &self,
            config: &TlsConfig,
            reports: &[ProcessReport],
        ) -> Vec<TlsRuntimeInfo> {
            let mut info: BTreeMap<u32, TlsRuntimeInfo> = BTreeMap::new();
            let mut all = vec![
                Runtime::OpenSsl,
                Runtime::BoringSsl,
                Runtime::LibreSsl,
                Runtime::GoTls,
                Runtime::Rustls,
                Runtime::GnuTls,
                Runtime::Nss,
                Runtime::WolfSsl,
                Runtime::MbedTls,
                Runtime::AwsLc,
            ];
            all.retain(|runtime| selected(config, *runtime));
            for runtime in all {
                let supported = !profiles::for_runtime(runtime).is_empty();
                let attached_probes = self
                    .attachments
                    .iter()
                    .filter(|attachment| attachment.runtime == runtime)
                    .count();
                let attached_images = self
                    .attachments
                    .iter()
                    .filter(|attachment| attachment.runtime == runtime)
                    .map(|attachment| (attachment.process, &attachment.image))
                    .collect::<HashSet<_>>()
                    .len();
                let attached_processes = self
                    .attachments
                    .iter()
                    .filter(|attachment| attachment.runtime == runtime)
                    .map(|attachment| attachment.process)
                    .collect::<HashSet<_>>()
                    .len();
                let detected_processes = reports
                    .iter()
                    .filter(|report| {
                        report.runtimes.iter().any(|image| {
                            image.runtime == runtime
                                && image.confidence >= discovery::Confidence::Medium
                        })
                    })
                    .count();
                info.insert(
                    runtime.to_wire(),
                    TlsRuntimeInfo {
                        runtime,
                        attached_probes,
                        attached_images,
                        detected_processes,
                        attached_processes,
                        last_error: self
                            .failed_images
                            .iter()
                            .filter(|((_, failed_runtime, _), _)| *failed_runtime == runtime)
                            .max_by_key(|(_, (time, _))| *time)
                            .map(|(_, (_, error))| error.clone()),
                        supported,
                    },
                );
            }
            info.into_values().collect()
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct KernelCounters {
        emitted: u64,
        ringbuf_drops: u64,
        read_failures: u64,
    }

    unsafe impl aya::Pod for KernelCounters {}

    fn arch() -> &'static str {
        std::env::consts::ARCH
    }

    fn selected(config: &TlsConfig, runtime: Runtime) -> bool {
        match runtime {
            Runtime::OpenSsl => config.probes.openssl,
            Runtime::BoringSsl => config.probes.boringssl,
            Runtime::LibreSsl => config.probes.libressl,
            Runtime::GoTls => config.probes.gotls,
            Runtime::Rustls => config.probes.rustls,
            Runtime::GnuTls => config.probes.gnutls,
            Runtime::Nss => config.probes.nss,
            Runtime::WolfSsl => config.probes.wolfssl,
            Runtime::MbedTls => config.probes.mbedtls,
            Runtime::AwsLc => config.probes.awslc,
            Runtime::Other(_) => false,
        }
    }

    pub(super) fn start(config: TlsConfig) -> Result<TlsHandle, TlsStartError> {
        let mut manager = Manager::load(&config)?;
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let events = Arc::new(AtomicU64::new(0));
        let counter = Arc::clone(&events);
        let stats = Arc::new(EventStats::default());
        let thread_stats = Arc::clone(&stats);
        let errors = Arc::new(Mutex::new(Vec::new()));
        let thread_errors = Arc::clone(&errors);
        let records = Arc::new(Mutex::new(Vec::new()));
        let thread_records = Arc::clone(&records);
        let runtimes = Arc::new(Mutex::new(Vec::new()));
        let thread_runtimes = Arc::clone(&runtimes);
        let interval = config.discovery.interval.max(Duration::from_millis(200));
        // Reused across drains: the ring buffer is read at most every 50ms,
        // and reusing one buffer keeps the hot loop allocation-free when the
        // TLS subsystem is idle.
        let mut batch = Vec::new();

        let thread = std::thread::Builder::new()
            .name("lidlesseye-tls".to_string())
            .spawn(move || {
                let mut next_scan = std::time::Instant::now();
                while !flag.load(Ordering::Relaxed) {
                    let now = std::time::Instant::now();
                    if now >= next_scan {
                        let reports = discovery::scan_processes(&config.discovery);
                        let reports: Vec<ProcessReport> = reports
                            .into_iter()
                            .filter(|report| {
                                !discovery::is_excluded(report, &config.limits.excluded_processes)
                            })
                            .collect();
                        for report in &reports {
                            manager.attach_process(report, &config);
                        }
                        manager.detach_gone(&reports);
                        next_scan = now + interval;
                        if let Ok(mut stored) = thread_errors.lock() {
                            stored.clear();
                            stored.extend(manager.attach_errors.iter().cloned());
                        }
                        let runtimes = manager.runtime_info(&config, &reports);
                        report_diagnostics(&runtimes, reports.len());
                        if let Ok(mut stored) = thread_runtimes.lock() {
                            *stored = runtimes;
                        }
                    }
                    batch.clear();
                    manager.drain(&mut batch, &thread_stats, &config);
                    if !batch.is_empty() {
                        counter.fetch_add(batch.len() as u64, Ordering::Relaxed);
                        if let Ok(mut queue) = thread_records.lock() {
                            queue.extend(batch.drain(..));
                            let limit = config.limits.max_pending_events;
                            if queue.len() > limit {
                                let excess = queue.len() - limit;
                                queue.drain(..excess);
                                thread_stats
                                    .dropped_events
                                    .fetch_add(excess as u64, Ordering::Relaxed);
                            }
                        }
                    }
                    let (drops, read_failures) = manager.kernel_counters();
                    // Kernel counters only ever grow and user-space drops are
                    // counted separately: take the maximum so neither source
                    // overwrites the other's count.
                    thread_stats
                        .dropped_events
                        .fetch_max(drops, Ordering::Relaxed);
                    thread_stats
                        .read_failures
                        .fetch_max(read_failures, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(50));
                }
                // Dropping `manager` detaches every link and unloads the object.
            })
            .map_err(|err| TlsStartError::Thread(err.to_string()))?;

        Ok(TlsHandle {
            stop,
            thread: Some(thread),
            events,
            stats,
            errors,
            records,
            runtimes,
        })
    }

    fn report_diagnostics(runtimes: &[TlsRuntimeInfo], scanned: usize) {
        use lidlesseye_core::agent::ProbeState;
        let links: usize = runtimes.iter().map(|runtime| runtime.attached_probes).sum();
        crate::diagnostics::record(
            "discovery",
            "TLS discovery",
            if links > 0 {
                ProbeState::Attached
            } else {
                ProbeState::Waiting
            },
            0,
            Some(format!(
                "{scanned} processes scanned · {links} active links"
            )),
            None,
        );
        for runtime in runtimes {
            let (state, error) = match (runtime.detected_processes, runtime.attached_processes) {
                (0, _) => (ProbeState::Waiting, None),
                (_, 0) => (
                    ProbeState::Error,
                    Some(
                        runtime
                            .last_error
                            .clone()
                            .unwrap_or_else(|| "No compatible attachment".into()),
                    ),
                ),
                (detected, attached) if detected > attached => (
                    ProbeState::Partial,
                    Some(runtime.last_error.clone().unwrap_or_else(|| {
                        "Some detected processes have no compatible attachment".into()
                    })),
                ),
                _ => (ProbeState::Attached, None),
            };
            crate::diagnostics::record(
                "uprobe",
                &format!("{:?}", runtime.runtime),
                state,
                runtime.attached_probes,
                Some(format!(
                    "{}/{} processes attached · {} mapped images",
                    runtime.attached_processes, runtime.detected_processes, runtime.attached_images
                )),
                error,
            );
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::*;

    pub(super) fn start(_config: TlsConfig) -> Result<TlsHandle, TlsStartError> {
        Err(TlsStartError::UnsupportedPlatform)
    }
}
