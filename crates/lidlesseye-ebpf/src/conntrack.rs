//! Connection-level accounting from eBPF.
//!
//! Loads `bpf/net.bpf.c`, which observes `sock:inet_sock_set_state` and three
//! kernel functions, and hands one [`Flow`] per address pair and window to the
//! caller. The counters are deltas: the kernel-side map is drained and cleared
//! once per interval, so summing them over the dashboard's time range is what
//! makes the map follow the same window as the flamegraph.
//!
//! ## Why this replaces polling `/proc/net/tcp`
//!
//! Three things polling cannot do. It sees only sockets that are open at the
//! instant of the scan. It cannot tell how many bytes a connection carried. And
//! the server side of a same-node pod-to-ClusterIP connection has had its
//! source address rewritten by kube-proxy (hairpin SNAT), so polling cannot
//! name the client of such a connection — the reason a large part of the map
//! used to collapse into `external`. A socket-level probe sees the addresses
//! the application wrote, before NAT.
//!
//! The kernel object is separate from the profiler's so that a kernel which
//! rejects one of these programs only costs the map its byte counters; the
//! caller falls back to polling when [`start`] fails.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use aya::Ebpf;
use aya::maps::perf::{PerfEvent, PerfEventArrayBuffer};
use aya::maps::{HashMap as AyaHashMap, MapData, PerfEventArray};
use aya::programs::KProbe;
use tracing::{debug, info, warn};

use crate::l7;
use crate::procfs;

// Read the object from the source tree rather than `OUT_DIR`. The build script
// refreshes it there, and rustc records the file in the crate's dependency
// list, so editing the `.c` recompiles whatever embeds it. With the object in
// `OUT_DIR` cargo reruns the build script but can still consider the crate
// fresh, and the binary keeps the previous bytes — which cost an afternoon of
// chasing a verifier error that the checked-in object did not contain.
const NET_BPF: &[u8] = include_bytes!("../bpf/net.bpf.o");

/// Pages per CPU of the payload ring buffer. Each page is 4 KiB, and the
/// collector drains every `flush_interval`, so this is a burst allowance.
///
/// A sample is up to 2104 bytes once the header is accounted for, and a window
/// allows twelve per flow. 256 pages — 1 MiB per CPU, so about 20 MiB on a
/// twenty-CPU node — holds a few hundred samples, which covers a burst of new
/// connections between two drains. The counter that matters is `lost`: the
/// agent logs an overflow, so this is a measured budget rather than a guess.
const PERF_PAGES: usize = 256;

/// Ceiling on the cgroup-keyed TLS detail kept between windows. A cgroup with
/// no traffic for this many samples has long stopped being interesting, and the
/// kernel map this mirrors holds 4096 entries.
const CGROUP_CACHE: usize = 4096;

/// How many drains a connection detail survives without being used.
///
/// Two is the smallest number that covers the cases that matter. A sample that
/// arrives just after a drain is picked up by the next one; a client that sends
/// its request and then waits is covered by the second. Keeping it small also
/// keeps the map proportional to a few windows of live connections rather than
/// to everything the node has ever talked to.
const L7_KEEP_WINDOWS: u64 = 2;

const AF_INET: u16 = 2;
const AF_INET6: u16 = 10;

const ROLE_CLIENT: u32 = 1;
const ROLE_SERVER: u32 = 2;

/// Which end of the connection the observing socket is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// The socket opened the connection.
    Client,
    /// The socket accepted it.
    Server,
    /// A transition that did not carry the handshake; kept for byte-only rows.
    Unknown,
}

/// One address pair as the kernel reported it, with the counters that
/// accumulated during the window it was drained from.
#[derive(Debug, Clone)]
pub struct Flow {
    /// Local end of the observing socket: the pod that owns it.
    pub local: (IpAddr, u16),
    /// The peer.
    pub remote: (IpAddr, u16),
    pub role: Role,
    /// Completed handshakes in this window.
    pub opens: u64,
    /// Bytes this pod sent to, and received from, the peer.
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub retransmits: u64,
    /// Sum of the round-trip times of the connections that closed in this
    /// window, and how many of them there were. Kept as a sum so that summing
    /// windows keeps the average exact.
    pub rtt_us_sum: u64,
    pub rtt_samples: u64,
    /// Cgroup id of the task that opened the connection, when the probe saw
    /// the handshake. Zero for a socket that predates the agent, and for a
    /// server-side socket (its handshake runs in softirq, where "current" is
    /// unrelated to the connection). It is what names the container that
    /// dialled, down to the sidecar.
    pub cgroup: u64,
    /// Bit set of application protocols recognised in the payload — by the
    /// agent, from the sampled bytes, not by the kernel. Zero means nothing
    /// parseable was seen and the map falls back to the server port's guess.
    pub protocols: u32,
    /// `Host:` header of the last client request, empty when the flow carried
    /// no HTTP or the client sent none. This is the name the application asked
    /// for, which a ClusterIP or load balancer address cannot tell you.
    pub host: String,
    /// Last SQL text seen from the client (MySQL COM_QUERY or PostgreSQL
    /// Query/Parse), empty when the flow carried no database protocol.
    pub sql: String,
    /// Statements observed on this flow since the previous drain. The service
    /// map turns each into a SQL insight observation before the counter window
    /// is forgotten; `sql` remains the latest one for the edge tooltip.
    pub sql_events: Vec<String>,
}

impl Flow {
    /// Average round-trip time, when at least one connection closed.
    pub fn avg_rtt_us(&self) -> Option<u32> {
        if self.rtt_samples == 0 {
            return None;
        }
        Some((self.rtt_us_sum / self.rtt_samples).min(u64::from(u32::MAX)) as u32)
    }
}

/// Tunables.
#[derive(Debug, Clone)]
pub struct ConntrackConfig {
    /// How often the kernel map is drained. Matches the service map window.
    pub flush_interval: Duration,
    /// Attach a uprobe to TLS libraries so encrypted HTTP and database
    /// traffic can contribute a Host and a SQL statement.
    pub ssl_uprobe: bool,
}

impl Default for ConntrackConfig {
    fn default() -> Self {
        ConntrackConfig {
            flush_interval: Duration::from_secs(10),
            ssl_uprobe: crate::tls::TlsConfig::from_env().enabled,
        }
    }
}

/// Handle to a running collector.
pub struct ConntrackHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    flows: Arc<AtomicU64>,
}

impl ConntrackHandle {
    /// Total flows observed since start, for a status line.
    pub fn flows(&self) -> u64 {
        self.flows.load(Ordering::Relaxed)
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for ConntrackHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

// SAFETY: `#[repr(C)]`, no padding, no pointers.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
struct FlowKey {
    saddr: [u8; 16],
    daddr: [u8; 16],
    sport: u16,
    dport: u16,
    family: u16,
    pad: u16,
}

unsafe impl aya::Pod for FlowKey {}

impl FlowKey {
    fn reversed(self) -> Self {
        Self {
            saddr: self.daddr,
            daddr: self.saddr,
            sport: self.dport,
            dport: self.sport,
            ..self
        }
    }
    /// Rebuild the key from the 40 raw bytes a ring-buffer sample carries.
    fn from_ne_bytes(bytes: &[u8; 40]) -> Self {
        let mut key = FlowKey::default();
        key.saddr.copy_from_slice(&bytes[0..16]);
        key.daddr.copy_from_slice(&bytes[16..32]);
        key.sport = u16::from_ne_bytes([bytes[32], bytes[33]]);
        key.dport = u16::from_ne_bytes([bytes[34], bytes[35]]);
        key.family = u16::from_ne_bytes([bytes[36], bytes[37]]);
        key.pad = u16::from_ne_bytes([bytes[38], bytes[39]]);
        key
    }
}

// SAFETY: as above; nine 64-bit and two 32-bit counters.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct FlowStats {
    opens: u64,
    tx_bytes: u64,
    rx_bytes: u64,
    retransmits: u64,
    rtt_us_sum: u64,
    rtt_samples: u64,
    cgroup: u64,
    role: u32,
    /// Bit set of protocols the classifier recognised. Zero until the first
    /// send of the window is inspected; the agent adds what its own parsers
    /// recognise on top.
    protocols: u32,
    /// Payload samples already emitted for this flow in the window.
    l7_samples: u32,
}

unsafe impl aya::Pod for FlowStats {}

/// What the probes have told user space about a connection's payloads since
/// the last window.
///
/// Two indexings, because the two probes know different things. A send on a
/// socket names its connection, so the detail is exact. A TLS write has no
/// socket at all, so its detail is keyed by cgroup and applies to whatever
/// that task opened. The kernel map is not consulted for either: the samples
/// arrive as ring-buffer events, and this is where they are accumulated.
#[derive(Default)]
struct L7Cache {
    /// Latest detail per connection, with the window it was last useful in.
    ///
    /// The window is what keeps this honest. The kernel's `flows` map is
    /// cleared at every drain, so a connection that persists but stays idle
    /// has no key in it — and pruning by that key set dropped a `Host:` the
    /// moment the client stopped talking, which is exactly when a reader wants
    /// to know what it asked for. A short connection that sent right *after* a
    /// drain lost its Host for the same reason: the sample landed in this map
    /// but its key was already gone from the counter map.
    ///
    /// So an entry is dropped by age instead, and a window or two of slack
    /// covers both the idle client and the sample that arrives just past a
    /// drain boundary.
    by_flow: HashMap<FlowKey, FlowStamp>,
    sql_without_peer: Vec<SqlWithoutPeer>,
    /// Latest detail per cgroup, with the arrival order used to bound it.
    by_cgroup: HashMap<u64, Stamped>,
    seq: u64,
    /// How many drains have happened. Stamped onto a detail when it is used,
    /// so the age of an unused detail is a fact rather than a guess.
    window: u64,
    /// Samples the kernel dropped because the ring buffer was full.
    lost: u64,
    /// Records read from the ring, and how they resolved. Counters rather than
    /// logs: a busy node produces thousands a second, and the ratio is what
    /// tells an operator the probes are alive.
    seen: u64,
    parsed: u64,
    unparsed: u64,
    /// Header blocks seen so far for a request that has not finished arriving.
    ///
    /// `write()` is not what a socket sees: a request larger than the socket's
    /// send buffer is handed to `tcp_sendmsg` in pieces, and the probe samples
    /// whichever pieces the window's budget allows. The `Host:` of a request
    /// 340 bytes in can therefore land in the second piece, in a sample that
    /// starts mid-header and matches no request line. Reassembling by flow is
    /// what turns those pieces back into the one request the client wrote.
    partial: HashMap<FlowKey, PartialHead>,
    /// Flows whose raw payloads were recognised as TLS records, with the
    /// window they were last seen in.
    ///
    /// Go and Rust TLS stacks (crypto/tls, rustls, ...) run in user space and
    /// are not attached by the TLS uprobe subsystem, so their writes reach
    /// the payload parser as ciphertext. A record that starts at a record
    /// boundary is rejected by `l7::parse` itself; this set also covers the
    /// later writes of a connection, which may begin mid-record and by chance
    /// start with `Q`/`P` + a plausible PostgreSQL length or a MySQL packet
    /// header. Once a flow has spoken TLS, none of its raw sends are parsed
    /// as plaintext again; decrypted records from the TLS manager still
    /// arrive through `absorb_tls` and are not affected.
    tls_flows: HashMap<FlowKey, u64>,
}

/// A request whose header block has not been seen in full yet.
struct PartialHead {
    bytes: Vec<u8>,
    window: u64,
}

/// Ceiling on a reassembled header block. The sample size bounds one piece; a
/// request can be split into several, and this is where the sum stops. Real
/// header blocks are well under a kilobyte; the room is for cookies.
const PARTIAL_HEAD_MAX: usize = 8192;

/// A client statement observed in a known pod without a resolved TCP peer.
pub struct SqlWithoutPeer {
    pub pod_uid: String,
    pub protocol: u32,
    pub statement: String,
}

const SQL_WITHOUT_PEER_LIMIT: usize = 4096;

struct Stamped {
    detail: l7::Detail,
    seq: u64,
}

/// A detail plus the drain it was last used in.
struct FlowStamp {
    detail: l7::Detail,
    window: u64,
    /// Each statement observed for this flow since the last drain.
    sql_events: Vec<String>,
    sql_role: Role,
}

impl FlowStamp {
    fn apply(&mut self, flow: &mut Flow, window: u64) {
        flow.protocols |= self.detail.protocol;
        copy_detail(flow, &self.detail);
        if !self.sql_events.is_empty() && flow.role == Role::Unknown {
            flow.role = self.sql_role;
        }
        flow.sql_events.append(&mut self.sql_events);
        self.window = window;
    }
}

impl L7Cache {
    fn absorb_tls_records(&mut self, records: Vec<crate::tls::TlsRecord>) {
        use crate::tls::events::Direction;
        let mut pod_uids = HashMap::new();
        for record in records {
            if record.flow.is_none()
                && record.direction() == Direction::Outbound
                && self.sql_without_peer.len() < SQL_WITHOUT_PEER_LIMIT
                && let Some(detail) = record
                    .observation
                    .as_ref()
                    .map(|observation| &observation.detail)
                && let Some(statement) = &detail.sql
                && let Some(uid) = pod_uids.entry(record.event.pid).or_insert_with(|| {
                    procfs::read_cgroup(record.event.pid)
                        .and_then(|cgroup| procfs::parse_pod_uid(&cgroup))
                })
            {
                self.sql_without_peer.push(SqlWithoutPeer {
                    pod_uid: uid.clone(),
                    protocol: detail.protocol,
                    statement: statement.clone(),
                });
                self.parsed += 1;
                continue;
            }
            self.absorb_tls(&record);
        }
    }

    fn apply(&mut self, key: &FlowKey, flow: &mut Flow) {
        let window = self.window;
        if let Some(stamped) = self.by_flow.get_mut(key) {
            stamped.apply(flow, window);
        }
        if let Some(stamped) = self.by_cgroup.get(&flow.cgroup) {
            copy_detail(flow, &stamped.detail);
        }
    }

    /// A parsed statement with an exact socket tuple is still an observation
    /// when the independently sampled traffic counters missed that socket.
    fn drain_sql_without_counters(&mut self, out: &mut Vec<Flow>) {
        for (key, stamp) in &mut self.by_flow {
            if !stamp.sql_events.is_empty()
                && let Some(mut flow) = to_flow(key, &FlowStats::default())
            {
                stamp.apply(&mut flow, self.window);
                out.push(flow);
            }
        }
    }

    /// Fold one decrypted TLS record into the same detail the plaintext
    /// probes feed.
    ///
    /// The unified TLS manager already correlated the event to a flow key and
    /// parsed its plaintext; this only stores the result. A record whose
    /// payload named no known protocol still refreshes an existing entry when
    /// it carries a host or statement, and a record with neither a flow nor a
    /// parse is counted and dropped — it cannot name a connection or a
    /// protocol, and guessing from the process would attach one client's Host
    /// to another connection of the same cgroup.
    fn absorb_tls(&mut self, record: &crate::tls::TlsRecord) -> bool {
        let Some(bytes) = &record.flow else {
            self.unparsed += 1;
            return false;
        };
        let key = FlowKey::from_ne_bytes(bytes);
        let detail = record.observation.as_ref().map(|obs| &obs.detail);
        let sql = detail.and_then(|detail| detail.sql.clone());
        let sql_role = match record.direction() {
            crate::tls::events::Direction::Outbound => Role::Client,
            crate::tls::events::Direction::Inbound => Role::Server,
        };
        if detail.is_none() && sql.is_none() {
            self.unparsed += 1;
            return false;
        }
        self.parsed += 1;
        match self.by_flow.entry(key) {
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                let stamp = slot.get_mut();
                stamp.window = self.window;
                if let Some(sql) = &sql {
                    stamp.sql_events.push(sql.clone());
                    stamp.sql_role = sql_role;
                }
                if let Some(detail) = detail {
                    // A connection can carry more than one protocol (HTTP
                    // request then a SQL statement); `apply` ORs the bits into
                    // the flow, so the stored detail keeps the union too.
                    stamp.detail.protocol |= detail.protocol;
                    if detail.host.is_some() {
                        stamp.detail.host = detail.host.clone();
                    }
                    if detail.sql.is_some() {
                        stamp.detail.sql = detail.sql.clone();
                    }
                }
            }
            std::collections::hash_map::Entry::Vacant(slot) => {
                let Some(detail) = detail else {
                    self.parsed -= 1;
                    self.unparsed += 1;
                    return false;
                };
                slot.insert(FlowStamp {
                    detail: detail.clone(),
                    window: self.window,
                    sql_events: sql.into_iter().collect(),
                    sql_role,
                });
            }
        }
        true
    }

    /// Drop details that no flow has needed for `L7_KEEP_WINDOWS` drains.
    ///
    /// Age, not membership of the current window's key set: see `by_flow`.
    fn retain(&mut self) {
        let floor = self.window.saturating_sub(L7_KEEP_WINDOWS);
        self.by_flow.retain(|_, entry| entry.window >= floor);
        self.tls_flows.retain(|_, window| *window >= floor);
        // A half-seen request whose connection never sends the rest would
        // otherwise sit here for the life of the process.
        self.partial.retain(|_, entry| entry.window >= floor);
        if self.by_cgroup.len() > CGROUP_CACHE {
            let floor = self.seq.saturating_sub(CGROUP_CACHE as u64 / 2);
            self.by_cgroup.retain(|_, entry| entry.seq > floor);
        }
    }

    /// Stitch a request's pieces back together for one connection.
    ///
    /// A request larger than the socket's send buffer reaches `tcp_sendmsg` in
    /// several calls, and the probe samples the ones its budget allows. The
    /// second piece starts mid-header, matches no request line, and used to be
    /// dropped — which is why a `Host:` 340 bytes in appeared only when the
    /// client happened to write the whole request in one syscall.
    ///
    /// A sample that starts with a request line replaces the buffer: requests
    /// pipeline on one connection, and the newest is the one worth naming. A
    /// sample that starts anywhere else is appended, and only a buffer that has
    /// closed its header block is parsed — half a block cut mid-value is a
    /// wrong answer, not a partial one.
    fn reassemble(
        &mut self,
        key: FlowKey,
        payload: &[u8],
        parsed: Option<l7::Detail>,
    ) -> Option<l7::Detail> {
        // A sample starting with a request line opens a fresh pending request.
        // Requests pipeline on one connection, so the newest replaces the old.
        if l7::is_http_request(payload) {
            // A request answered on its own needs no reassembly.
            if let Some(ready) = parsed.as_ref()
                && (ready.host.is_some() || ready.sql.is_some())
            {
                self.partial.remove(&key);
                return parsed;
            }
            self.partial.insert(
                key,
                PartialHead {
                    bytes: payload.to_vec(),
                    window: self.window,
                },
            );
            return parsed;
        }

        // A sample that already names a host or a statement answers on its own.
        if let Some(ready) = parsed.as_ref()
            && (ready.host.is_some() || ready.sql.is_some())
        {
            self.partial.remove(&key);
            return parsed;
        }

        // Otherwise treat it as a continuation of a pending request. This is
        // the case that used to be dropped: the second piece starts mid-header
        // and matches no request line, so `parse` returned None for it.
        match self.partial.get_mut(&key) {
            Some(entry) if entry.bytes.len() < PARTIAL_HEAD_MAX => {
                entry.bytes.extend_from_slice(payload);
                entry.window = self.window;
            }
            _ => return parsed,
        }

        // Only a buffer whose header block has closed can be parsed: half a
        // block cut mid-value is a wrong answer, not a partial one.
        let closed = self
            .partial
            .get(&key)
            .is_some_and(|entry| entry.bytes.windows(4).any(|w| w == b"\r\n\r\n"));
        if !closed {
            return parsed;
        }
        let joined = self
            .partial
            .get(&key)
            .and_then(|entry| l7::parse(&entry.bytes));
        if let Some(full) = joined {
            self.partial.remove(&key);
            if full.host.is_some() || full.sql.is_some() {
                return Some(full);
            }
        }
        parsed
    }

    fn absorb(&mut self, event: PerfEvent<'_>) {
        match event {
            PerfEvent::Lost { count } => {
                self.lost = self.lost.saturating_add(count);
                warn!(
                    dropped = count,
                    total = self.lost,
                    "payload ring buffer overflow"
                );
            }
            PerfEvent::Sample { head, tail } => self.record(head, tail),
        }
    }

    fn record(&mut self, head: &[u8], tail: &[u8]) {
        self.seen += 1;
        // A sample that straddles the end of the ring arrives in two pieces.
        let mut joined;
        let raw = if tail.is_empty() {
            head
        } else {
            joined = Vec::with_capacity(head.len() + tail.len());
            joined.extend_from_slice(head);
            joined.extend_from_slice(tail);
            &joined
        };
        let Some(sample) = l7::decode(raw) else {
            if self.unparsed < 5 {
                debug!(
                    len = raw.len(),
                    head = ?&raw[..raw.len().min(64)],
                    "undecodable payload sample"
                );
            }
            self.unparsed += 1;
            return;
        };
        match sample.flow {
            Some(bytes) => {
                let key = FlowKey::from_ne_bytes(&bytes);
                // Ciphertext must never reach the plaintext parsers. A sample
                // that starts with a TLS record header marks the flow, and
                // every later raw send on a marked flow is dropped: a Go or
                // rustls client splits a large record across several writes,
                // and the continuation starts mid-record where the header
                // check cannot see it.
                if crate::tls::l7::looks_like_tls_record(sample.payload) {
                    let newly_identified = !self.tls_flows.contains_key(&key);
                    self.tls_flows.insert(key, self.window);
                    self.tls_flows.insert(key.reversed(), self.window);
                    // Discard any earlier guesses made before the first TLS
                    // record was observed on an already established socket.
                    if newly_identified {
                        self.partial.remove(&key);
                        self.partial.remove(&key.reversed());
                        self.by_flow.remove(&key);
                        self.by_flow.remove(&key.reversed());
                    }
                    self.unparsed += 1;
                    return;
                }
                if self.tls_flows.contains_key(&key) {
                    self.tls_flows.insert(key, self.window);
                    self.unparsed += 1;
                    return;
                }
                let parsed = l7::parse(sample.payload);
                // Reassembly runs even when `parse` returned None: the second
                // piece of a split request starts mid-header, matches no
                // request line, and is exactly the piece that carries a `Host:`
                // past the first sample. Stitching by flow is the only place
                // the request exists whole.
                let Some(detail) = self.reassemble(key, sample.payload, parsed) else {
                    if self.unparsed < 8 {
                        debug!(
                            payload = ?&sample.payload[..sample.payload.len().min(12)],
                            "unrecognised payload sample"
                        );
                    }
                    self.unparsed += 1;
                    return;
                };
                self.parsed += 1;
                if let Some(host) = &detail.host
                    && self.by_flow.len() < 64
                {
                    debug!(host, "HTTP host read from a send buffer");
                }
                match self.by_flow.entry(key) {
                    std::collections::hash_map::Entry::Occupied(mut slot) => {
                        let stamp = slot.get_mut();
                        stamp.window = self.window;
                        if let Some(sql) = &detail.sql {
                            stamp.sql_events.push(sql.clone());
                            stamp.sql_role = Role::Client;
                        }
                        stamp.detail = detail;
                    }
                    std::collections::hash_map::Entry::Vacant(slot) => {
                        let mut sql_events = Vec::new();
                        if let Some(sql) = &detail.sql {
                            sql_events.push(sql.clone());
                        }
                        slot.insert(FlowStamp {
                            detail,
                            window: self.window,
                            sql_events,
                            sql_role: Role::Client,
                        });
                    }
                }
            }
            None => {
                let parsed = l7::parse(sample.payload);
                // TLS detail is keyed by cgroup; it is one write, so there is
                // nothing to stitch.
                let Some(detail) = parsed else {
                    if self.unparsed < 5 {
                        debug!(
                            payload = ?&sample.payload[..sample.payload.len().min(12)],
                            "unrecognised payload sample"
                        );
                    }
                    self.unparsed += 1;
                    return;
                };
                self.parsed += 1;
                if self.by_cgroup.len() < 32 {
                    debug!(
                        cgroup = sample.cgroup,
                        payload = ?&sample.payload[..sample.payload.len().min(16)],
                        "TLS payload sample"
                    );
                }
                self.seq += 1;
                self.by_cgroup.insert(
                    sample.cgroup,
                    Stamped {
                        detail,
                        seq: self.seq,
                    },
                );
            }
        }
    }
}

fn copy_detail(flow: &mut Flow, detail: &l7::Detail) {
    if let Some(host) = &detail.host {
        flow.host.clone_from(host);
    }
    if let Some(sql) = &detail.sql {
        flow.sql.clone_from(sql);
    }
}

/// The ring buffers, one per CPU, plus the map they are registered in. The
/// array must outlive the buffers: dropping it clears the map entries they
/// are reached through.
struct L7Ring {
    buffers: Vec<PerfEventArrayBuffer>,
    _array: PerfEventArray<MapData>,
}

impl L7Ring {
    fn drain(&mut self, cache: &mut L7Cache) {
        for buffer in &mut self.buffers {
            buffer.for_each(|event| cache.absorb(event));
        }
    }
}

/// Open one ring buffer per CPU. Best effort: a host where `perf_event_open`
/// is denied keeps the map and its counters, it just cannot name Hosts or SQL.
fn open_l7_ring(ebpf: &mut Ebpf) -> Result<L7Ring, String> {
    let Some(map) = ebpf.take_map("l7_events") else {
        return Err("net.bpf.o is missing the `l7_events` map".to_string());
    };
    let mut array =
        PerfEventArray::try_from(map).map_err(|err| format!("invalid `l7_events` map: {err}"))?;
    let cpus = aya::util::online_cpus().map_err(|(_, err)| err.to_string())?;
    let mut buffers = Vec::with_capacity(cpus.len());
    for cpu in cpus {
        let buffer = PerfEventArrayBuffer::open(cpu, PERF_PAGES)
            .map_err(|err| format!("could not open the perf ring for CPU {cpu}: {err}"))?;
        array
            .set(cpu, &buffer)
            .map_err(|err| format!("could not register the perf ring for CPU {cpu}: {err}"))?;
        buffers.push(buffer);
    }
    Ok(L7Ring {
        buffers,
        _array: array,
    })
}

/// Load the programs and start draining. `on_flows` runs on the collector
/// thread once per `flush_interval`.
///
/// Returns an error — the caller is expected to fall back to polling `/proc` —
/// when the object cannot be loaded or the state tracepoint cannot be attached.
pub fn start<F>(config: ConntrackConfig, on_flows: F) -> Result<ConntrackHandle, String>
where
    F: Fn(Vec<Flow>) + Send + 'static,
{
    start_with_sql(config, move |flows, _| {
        if !flows.is_empty() {
            on_flows(flows);
        }
    })
}

/// Start connection accounting and deliver SQL with an identified client pod
/// even when the process owns multiple TCP sockets and the peer is unknown.
pub fn start_with_sql<F>(config: ConntrackConfig, on_window: F) -> Result<ConntrackHandle, String>
where
    F: Fn(Vec<Flow>, Vec<SqlWithoutPeer>) + Send + 'static,
{
    if !procfs::is_privileged() {
        return Err("the conntrack collector must run as root (or with CAP_BPF)".to_string());
    }
    procfs::raise_memlock_limit();

    // Tell the send probe where the payload is. The layout moved in 6.16 and
    // the old access turned into an invalid call the verifier rejects, so the
    // offsets come from the kernel's own BTF instead of a CO-RE field name.
    let layout = crate::kernel_btf::iov_layout();
    let mut loader = aya::EbpfLoader::new();
    match &layout {
        Ok(layout) => {
            debug!(?layout, "payload offsets resolved from kernel BTF");
            loader.override_global("msg_iter_offset", &layout.msg_iter, true);
            loader.override_global("iov_ptr_offset", &layout.iov_ptr, true);
        }
        Err(err) => warn!(
            error = %err,
            "kernel BTF did not describe the payload layout; keeping the built-in default"
        ),
    }
    let mut ebpf = loader
        .load(NET_BPF)
        .map_err(|err| format!("failed to load net.bpf.o: {err}"))?;

    // The data probes are best effort: a kernel that renames or inlines one of
    // these keeps the map, it just cannot report bytes and retransmits. They
    // are attached first so that a failure of the lifecycle probe below still
    // leaves a record of what this kernel does support.
    let mut attached: Vec<&'static str> = Vec::new();
    for (program, symbols) in [
        // Two programs on one kprobe: the classifiers are what push a single
        // program past the verifier's instruction ceiling, and verified
        // separately each stays well below it. Order matters only in that the
        // classifier should see a flow before its first payload is sampled.
        ("lidlesseye_tcp_classify", &["tcp_sendmsg"][..]),
        ("lidlesseye_tcp_send", &["tcp_sendmsg"][..]),
        ("lidlesseye_tcp_recv", &["tcp_cleanup_rbuf"][..]),
        ("lidlesseye_tcp_retrans", &["tcp_retransmit_skb"][..]),
    ] {
        match attach_kprobe(&mut ebpf, program, symbols) {
            Some(symbol) => attached.push(symbol),
            None => warn!(
                program,
                "could not attach connection accounting probe; its counters stay zero"
            ),
        }
    }
    // The lifecycle probe is the one that must work: without it there are no
    // connections at all.
    let state = attach_kprobe(
        &mut ebpf,
        "lidlesseye_tcp_state",
        &[
            "tcp_set_state",
            "tcp_set_state.isra.0",
            "tcp_set_state.constprop.0",
        ],
    )
    .ok_or_else(|| "could not attach to tcp_set_state".to_string())?;
    attached.push(state);
    info!(
        programs = %attached.join(","),
        object = env!("LIDLESSEYE_BPF_DIGEST"),
        "conntrack programs attached"
    );

    // Optional and best-effort: the unified TLS manager discovers processes,
    // attaches its validated profiles and emits plaintext events; a host with
    // no readable TLS library keeps the map, it just cannot name the Host or
    // the SQL behind encryption. `LIDLESSEYE_SSL_UPROBE=1` remains an alias
    // for enabling the subsystem through `TlsConfig::from_env`.
    let mut tls_config = crate::tls::TlsConfig::from_env();
    tls_config.enabled = config.ssl_uprobe;
    let tls = if tls_config.enabled {
        match crate::tls::start(tls_config) {
            Ok(handle) => {
                info!("TLS plaintext capture started");
                Some(handle)
            }
            Err(err) => {
                warn!(error = %err, "TLS plaintext capture unavailable; hosts and SQL behind encryption stay empty");
                None
            }
        }
    } else {
        None
    };

    // Payload samples arrive out of band from the counters, so the ring has to
    // be drained while waiting too: a burst that fills it loses samples, and
    // the burst is exactly what a dashboard is opened to see.
    let mut ring = match open_l7_ring(&mut ebpf) {
        Ok(ring) => Some(ring),
        Err(err) => {
            warn!(error = %err, "payload capture is off; hosts and SQL stay empty");
            None
        }
    };

    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    let flows = Arc::new(AtomicU64::new(0));
    let counter = Arc::clone(&flows);
    let interval = config.flush_interval.max(Duration::from_secs(1));

    let thread = thread::Builder::new()
        .name("lidlesseye-conntrack".to_string())
        .spawn(move || {
            let mut ebpf = ebpf;
            let mut cache = L7Cache::default();
            while !flag.load(Ordering::Relaxed) {
                let deadline = std::time::Instant::now() + interval;
                while std::time::Instant::now() < deadline && !flag.load(Ordering::Relaxed) {
                    if let Some(handle) = tls.as_ref() {
                        cache.absorb_tls_records(handle.take_records());
                    }
                    if let Some(ring) = ring.as_mut() {
                        ring.drain(&mut cache);
                    }
                    thread::sleep(Duration::from_millis(200));
                }
                if flag.load(Ordering::Relaxed) {
                    break;
                }
                if let Some(handle) = tls.as_ref() {
                    cache.absorb_tls_records(handle.take_records());
                }
                if let Some(ring) = ring.as_mut() {
                    ring.drain(&mut cache);
                }
                match drain(&mut ebpf, &mut cache) {
                    Ok(batch) => {
                        let sql_without_peer = std::mem::take(&mut cache.sql_without_peer);
                        if !batch.is_empty() || !sql_without_peer.is_empty() {
                            counter.fetch_add(batch.len() as u64, Ordering::Relaxed);
                            debug!(
                                flows = batch.len(),
                                sql_without_peer = sql_without_peer.len(),
                                samples = cache.seen,
                                parsed = cache.parsed,
                                unparsed = cache.unparsed,
                                lost = cache.lost,
                                "drained connection window"
                            );
                            on_window(batch, sql_without_peer);
                        }
                    }
                    Err(err) => warn!(error = %err, "could not drain connection counters"),
                }
            }
            info!("conntrack collector stopping, detaching eBPF programs");
        })
        .map_err(|err| format!("failed to spawn conntrack thread: {err}"))?;

    Ok(ConntrackHandle {
        stop,
        thread: Some(thread),
        flows,
    })
}

/// Load `program` once and attach it to the first symbol this kernel has.
///
/// Symbol names move between releases and compilers (`tcp_set_state` becomes
/// `tcp_set_state.isra.0` when GCC clones it), so candidates are tried in
/// order. Loading is separate from attaching because aya rejects a second
/// `load()` on a program that is already loaded.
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
            debug!(program, "program missing from net.bpf.o");
            return None;
        }
    };
    if let Err(err) = probe.load() {
        debug!(program, error = ?err, "could not load kprobe");
        return None;
    }
    for symbol in symbols {
        match probe.attach(symbol, 0) {
            Ok(_) => {
                debug!(program, symbol, "attached kprobe");
                return Some(symbol);
            }
            Err(err) => debug!(program, symbol, error = ?err, "kprobe attach failed"),
        }
    }
    None
}

fn drain(ebpf: &mut Ebpf, cache: &mut L7Cache) -> Result<Vec<Flow>, String> {
    let map = ebpf
        .map_mut("flows")
        .ok_or_else(|| "net.bpf.o is missing the `flows` map".to_string())?;
    let mut map: AyaHashMap<&mut MapData, FlowKey, FlowStats> =
        AyaHashMap::try_from(map).map_err(|err| format!("invalid `flows` map: {err}"))?;

    let keys: Vec<FlowKey> = map.keys().filter_map(|key| key.ok()).collect();
    let mut out = Vec::with_capacity(keys.len());
    for key in &keys {
        if let Ok(stats) = map.get(key, 0)
            && let Some(mut flow) = to_flow(key, &stats)
        {
            cache.apply(key, &mut flow);
            out.push(flow);
        }
    }
    cache.drain_sql_without_counters(&mut out);
    cache.retain();
    // The window counter moves after the prune so an entry recorded during
    // this drain is stamped with the window it was recorded in.
    cache.window = cache.window.saturating_add(1);
    // The counters are per window: clearing them here is what makes the next
    // drain a delta again. An update that lands between the read and the
    // delete is lost, which at this scale is a handful of bytes.
    for key in keys {
        let _ = map.remove(&key);
    }
    Ok(out)
}

fn to_flow(key: &FlowKey, stats: &FlowStats) -> Option<Flow> {
    let local = address(&key.saddr, key.family)?;
    let remote = address(&key.daddr, key.family)?;
    // A socket with no local port has not been bound (yet); a socket with no
    // peer port is a listener. Neither is a connection.
    if key.sport == 0 || key.dport == 0 {
        return None;
    }
    if local.is_loopback() || remote.is_loopback() {
        return None;
    }
    let role = match stats.role {
        ROLE_CLIENT => Role::Client,
        ROLE_SERVER => Role::Server,
        _ => Role::Unknown,
    };
    Some(Flow {
        local: (local, key.sport),
        remote: (remote, key.dport),
        role,
        opens: stats.opens,
        tx_bytes: stats.tx_bytes,
        rx_bytes: stats.rx_bytes,
        retransmits: stats.retransmits,
        rtt_us_sum: stats.rtt_us_sum,
        rtt_samples: stats.rtt_samples,
        cgroup: stats.cgroup,
        protocols: stats.protocols,
        host: String::new(),
        sql: String::new(),
        sql_events: Vec::new(),
    })
}

fn address(bytes: &[u8; 16], family: u16) -> Option<IpAddr> {
    match family {
        AF_INET => Some(IpAddr::V4(Ipv4Addr::new(
            bytes[0], bytes[1], bytes[2], bytes[3],
        ))),
        AF_INET6 => {
            let ip = Ipv6Addr::from(*bytes);
            // A dual-stack socket reports an IPv4 peer as `::ffff:a.b.c.d`.
            // The pod index, the Service index and `/proc/net/tcp` all know it
            // by its IPv4 form, so leaving it mapped would make every lookup
            // miss on a cluster that binds its sockets that way.
            Some(match ip.to_ipv4_mapped() {
                Some(v4) => IpAddr::V4(v4),
                None => IpAddr::V6(ip),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(saddr: [u8; 4], daddr: [u8; 4], sport: u16, dport: u16) -> FlowKey {
        let mut key = FlowKey {
            sport,
            dport,
            family: AF_INET,
            ..Default::default()
        };
        key.saddr[..4].copy_from_slice(&saddr);
        key.daddr[..4].copy_from_slice(&daddr);
        key
    }

    #[test]
    fn turns_a_kernel_key_into_addresses() {
        let flow = to_flow(
            &key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 8080),
            &FlowStats {
                opens: 3,
                rtt_us_sum: 1500,
                rtt_samples: 3,
                role: ROLE_CLIENT,
                ..Default::default()
            },
        )
        .expect("a bound client socket is a flow");
        assert_eq!(flow.local, ("10.0.0.2".parse().unwrap(), 43210));
        assert_eq!(flow.remote, ("10.0.0.7".parse().unwrap(), 8080));
        assert_eq!(flow.role, Role::Client);
        assert_eq!(flow.opens, 3);
        assert_eq!(flow.avg_rtt_us(), Some(500));
    }

    #[test]
    fn listeners_and_unbound_sockets_are_not_flows() {
        let stats = FlowStats::default();
        assert!(to_flow(&key([10, 0, 0, 2], [10, 0, 0, 7], 0, 8080), &stats).is_none());
        assert!(to_flow(&key([10, 0, 0, 2], [0, 0, 0, 0], 43210, 0), &stats).is_none());
    }

    #[test]
    fn loopback_traffic_is_dropped() {
        let stats = FlowStats::default();
        assert!(to_flow(&key([127, 0, 0, 1], [127, 0, 0, 1], 40000, 8080), &stats).is_none());
    }

    /// A dual-stack socket reports IPv4 as `::ffff:a.b.c.d`; keeping it mapped
    /// makes every pod and Service lookup miss, and the map draws those
    /// connections as "outside the cluster".
    #[test]
    fn an_ipv4_mapped_address_becomes_ipv4() {
        let mut key = FlowKey {
            sport: 9930,
            dport: 6443,
            family: AF_INET6,
            ..Default::default()
        };
        // ::ffff:172.18.0.4, little-endian words as the kernel writes them.
        key.saddr[10] = 0xff;
        key.saddr[11] = 0xff;
        key.saddr[12..16].copy_from_slice(&[172, 18, 0, 4]);
        key.daddr[10] = 0xff;
        key.daddr[11] = 0xff;
        key.daddr[12..16].copy_from_slice(&[10, 244, 0, 1]);
        let flow = to_flow(
            &key,
            &FlowStats {
                role: ROLE_SERVER,
                ..Default::default()
            },
        )
        .expect("a dual-stack socket is a flow");
        assert_eq!(flow.local, ("172.18.0.4".parse().unwrap(), 9930));
        assert_eq!(flow.remote, ("10.244.0.1".parse().unwrap(), 6443));
    }

    /// The bit values are duplicated between Rust and C because the kernel
    /// object cannot import the Rust enum. A source contract is the cheapest
    /// way to stop one side drifting; the object is compiled in CI as well.
    #[test]
    fn the_probe_and_the_core_agree_on_protocol_bits() {
        use lidlesseye_core::servicemap::protocol as p;
        let source = include_str!("../bpf/net.bpf.c");
        for (name, value) in [
            ("PROTO_HTTP", p::HTTP),
            ("PROTO_HTTPS", p::HTTPS),
            ("PROTO_POSTGRES", p::POSTGRES),
            ("PROTO_MYSQL", p::MYSQL),
            ("PROTO_MONGODB", p::MONGODB),
            ("PROTO_REDIS", p::REDIS),
            ("PROTO_MEMCACHED", p::MEMCACHED),
            ("PROTO_CASSANDRA", p::CASSANDRA),
            ("PROTO_KAFKA", p::KAFKA),
            ("PROTO_CLICKHOUSE", p::CLICKHOUSE),
            ("PROTO_ZOOKEEPER", p::ZOOKEEPER),
            ("PROTO_FOUNDATIONDB", p::FOUNDATIONDB),
            ("PROTO_HTTP2", p::HTTP2),
            ("PROTO_DNS", p::DNS),
            ("PROTO_GRPC", p::GRPC),
        ] {
            let expected = format!("#define {name:<17} (1U << {})", value.trailing_zeros());
            assert!(
                source.contains(&expected),
                "{name} changed on one side of the ABI"
            );
        }
        assert!(source.contains("lidlesseye_tcp_classify"));
        assert!(source.contains("classify_payload"));
    }

    /// The C struct and this mirror must stay byte-compatible: the kernel
    /// writes it, `aya` copies it, and a field added on one side alone would
    /// silently shift every counter that follows.
    #[test]
    fn the_flow_stats_layout_matches_the_probe() {
        let source = include_str!("../bpf/net.bpf.c");
        let struct_start = source
            .find("struct flow_stats {")
            .expect("flow_stats is in the object");
        let struct_end = source[struct_start..]
            .find("};")
            .expect("the struct is closed")
            + struct_start;
        let fields = &source[struct_start..struct_end];
        for field in ["opens", "tx_bytes", "rx_bytes", "retransmits"] {
            assert!(fields.contains(field), "{field} missing from flow_stats");
        }
        assert!(source.contains("read_send_payload"));
        assert!(source.contains("bpf_perf_event_output"));
    }

    #[test]
    fn a_classified_flow_carries_the_kernel_bits() {
        // The classifier runs in the kernel so a flow has a name even when no
        // payload is sampled; the agent's parser can only add to this.
        let flow = to_flow(
            &key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 8080),
            &FlowStats {
                protocols: 0x1001, // HTTP and ClickHouse
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(flow.protocols, 0x1001);
    }

    #[test]
    fn rtt_is_the_average_of_the_sampled_connections() {
        let flow = to_flow(
            &key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 8080),
            &FlowStats {
                rtt_us_sum: 12_000,
                rtt_samples: 4,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(flow.avg_rtt_us(), Some(3_000));
        // No sample yet: unknown, not zero.
        let flow = to_flow(
            &key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 8080),
            &FlowStats::default(),
        )
        .unwrap();
        assert_eq!(flow.avg_rtt_us(), None);
    }

    /// The bug this fixes: pruning by the current window's key set dropped a
    /// `Host:` as soon as the client stopped sending, and a short connection
    /// whose request landed just after a drain lost it entirely. Ageing the
    /// detail out instead keeps it for a couple of windows.
    #[test]
    fn a_host_survives_the_window_its_connection_was_not_counted_in() {
        let mut cache = L7Cache::default();
        let key = key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 8080);
        cache.by_flow.insert(
            key,
            FlowStamp {
                detail: l7::Detail {
                    protocol: lidlesseye_core::servicemap::protocol::HTTP,
                    host: Some("www.example.test".to_string()),
                    sql: None,
                },
                window: cache.window,
                sql_events: Vec::new(),
                sql_role: Role::Unknown,
            },
        );

        // The next drain has no counter for this socket (it went idle), yet the
        // answer must still be there.
        let mut flow = to_flow(
            &key,
            &FlowStats {
                opens: 1,
                role: ROLE_CLIENT,
                ..Default::default()
            },
        )
        .unwrap();
        cache.window = cache.window.saturating_add(1);
        cache.apply(&key, &mut flow);
        assert_eq!(flow.host, "www.example.test");
        assert_eq!(flow.protocols, lidlesseye_core::servicemap::protocol::HTTP);

        // Used again, so the window moves with it: `L7_KEEP_WINDOWS` more drains
        // still find it because each use refreshes the stamp.
        cache.retain();
        for _ in 0..L7_KEEP_WINDOWS {
            cache.window = cache.window.saturating_add(1);
            cache.apply(&key, &mut flow);
            cache.retain();
        }
        assert!(
            cache.by_flow.contains_key(&key),
            "a used detail must not age out"
        );

        // Unused for longer than the grace period, it does go.
        cache.window = cache.window.saturating_add(L7_KEEP_WINDOWS + 1);
        cache.retain();
        assert!(!cache.by_flow.contains_key(&key));
    }

    /// The bug this fixes: a request with the `Host:` past the first sampled
    /// piece arrives as several writes. The second piece starts mid-header and
    /// parses to nothing, so the old `record()` dropped it before it could be
    /// stitched — the host the client actually sent never reached the map.
    #[test]
    fn a_host_in_a_later_write_is_stitched_back_to_its_request() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43210, 80);

        // First piece: a request line whose header block is still open.
        let first = b"GET /deep HTTP/1.1\r\nAccept-Language: abcdefghij\r\n";
        let detail = cache.reassemble(k, first, l7::parse(first));
        assert!(detail.and_then(|d| d.host).is_none());

        // Second piece: starts mid-header, parses to None on its own, and carries
        // both the Host and the closing boundary.
        let second = b"Cookie: 0123456789\r\nHost: www.sdasdsadlong.com\r\n\r\n";
        let detail = cache
            .reassemble(k, second, l7::parse(second))
            .expect("the stitched block parses");
        assert_eq!(detail.host.as_deref(), Some("www.sdasdsadlong.com"));
        assert!(
            !cache.partial.contains_key(&k),
            "a finished block is removed"
        );
    }

    /// A half-seen header block must not age out only because the connection
    /// stopped sending mid-request.
    #[test]
    fn a_partial_request_is_dropped_after_the_grace_period() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43211, 80);
        let first = b"GET /deep HTTP/1.1\r\nAccept: abc\r\n";
        cache.reassemble(k, first, l7::parse(first));
        assert!(cache.partial.contains_key(&k));
        cache.window = cache.window.saturating_add(L7_KEEP_WINDOWS + 1);
        cache.retain();
        assert!(!cache.partial.contains_key(&k));
    }

    fn tls_record(key: &FlowKey, payload: &[u8]) -> crate::tls::TlsRecord {
        use crate::tls::events::{Direction, Runtime, TlsEvent};
        let mut bytes = [0u8; 40];
        bytes[0..16].copy_from_slice(&key.saddr);
        bytes[16..32].copy_from_slice(&key.daddr);
        bytes[32..34].copy_from_slice(&key.sport.to_ne_bytes());
        bytes[34..36].copy_from_slice(&key.dport.to_ne_bytes());
        bytes[36..38].copy_from_slice(&key.family.to_ne_bytes());
        bytes[38..40].copy_from_slice(&key.pad.to_ne_bytes());
        let event = TlsEvent {
            timestamp_ns: 1,
            pid: 100,
            tid: 100,
            runtime: Runtime::OpenSsl,
            direction: Direction::Outbound,
            tls_object: 0x1000,
            socket_cookie: 0x2000,
            cgroup: 0,
            fd: 3,
            flags: 0,
            captured_len: payload.len() as u32,
            original_len: payload.len() as u32,
            payload: payload.to_vec(),
        };
        let observation = crate::tls::l7::observe(&event);
        crate::tls::TlsRecord {
            event,
            flow: Some(bytes),
            observation,
        }
    }

    #[test]
    fn a_decrypted_tls_request_names_the_host_on_its_flow() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43220, 443);
        let record = tls_record(&k, b"GET /orders HTTP/1.1\r\nHost: api.example.com\r\n\r\n");
        assert!(cache.absorb_tls(&record));
        assert_eq!(cache.parsed, 1);
        assert_eq!(cache.unparsed, 0);
        assert!(cache.by_flow.contains_key(&k));

        let mut flow = to_flow(
            &k,
            &FlowStats {
                opens: 1,
                role: ROLE_CLIENT,
                ..Default::default()
            },
        )
        .unwrap();
        cache.apply(&k, &mut flow);
        assert_eq!(flow.host, "api.example.com");
        assert_eq!(flow.protocols, lidlesseye_core::servicemap::protocol::HTTP);
    }

    #[test]
    fn a_tls_response_keeps_the_host_its_request_named() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43221, 443);
        cache.absorb_tls(&tls_record(
            &k,
            b"GET /orders HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
        ));
        // The response carries no Host, only the protocol. It must not wipe
        // the host the request already recorded.
        let response = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        assert!(cache.absorb_tls(&tls_record(&k, response)));

        let mut flow = to_flow(
            &k,
            &FlowStats {
                opens: 1,
                role: ROLE_CLIENT,
                ..Default::default()
            },
        )
        .unwrap();
        cache.apply(&k, &mut flow);
        assert_eq!(flow.host, "api.example.com");
        assert_eq!(flow.protocols, lidlesseye_core::servicemap::protocol::HTTP);
    }

    #[test]
    fn encrypted_tls_bytes_never_name_a_protocol() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43222, 443);
        // A TLS application-data record: 0x17 0x03 0x03 plus length.
        let ciphertext = [0x17u8, 0x03, 0x03, 0x00, 0x10, 0xaa, 0xbb, 0xcc];
        let record = tls_record(&k, &ciphertext);
        assert!(record.observation.is_none());
        assert!(!cache.absorb_tls(&record));
        assert_eq!(cache.parsed, 0);
        assert_eq!(cache.unparsed, 1);
        assert!(!cache.by_flow.contains_key(&k));
    }

    #[test]
    fn a_tls_record_without_a_flow_is_counted_not_guessed() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43223, 443);
        let mut record = tls_record(&k, b"GET /orders HTTP/1.1\r\nHost: api.example.com\r\n\r\n");
        record.flow = None;
        assert!(!cache.absorb_tls(&record));
        assert_eq!(cache.unparsed, 1);
        assert!(cache.by_flow.is_empty());
    }

    #[test]
    fn sql_with_a_socket_tuple_is_drained_without_traffic_counters() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43224, 5432);
        let request = b"Q\x00\x00\x00\x0dSELECT 1\x00";
        assert!(cache.absorb_tls(&tls_record(&k, request)));

        let mut flows = Vec::new();
        cache.drain_sql_without_counters(&mut flows);
        assert_eq!(flows.len(), 1);
        assert_eq!(flows[0].sql_events, ["SELECT 1"]);
        assert_eq!(flows[0].role, Role::Client);
        assert_eq!(flows[0].opens, 0);
        cache.drain_sql_without_counters(&mut flows);
        assert_eq!(flows.len(), 1);
    }

    /// The raw `l7_event` record the kernel perf ring writes: the flow key,
    /// the cgroup, the payload length, then `flags` with `HAS_FLOW` set.
    fn raw_l7(key: &FlowKey, payload: &[u8]) -> Vec<u8> {
        let mut raw = Vec::with_capacity(56 + payload.len());
        raw.extend_from_slice(&key.saddr);
        raw.extend_from_slice(&key.daddr);
        raw.extend_from_slice(&key.sport.to_ne_bytes());
        raw.extend_from_slice(&key.dport.to_ne_bytes());
        raw.extend_from_slice(&key.family.to_ne_bytes());
        raw.extend_from_slice(&key.pad.to_ne_bytes());
        raw.extend_from_slice(&0u64.to_ne_bytes());
        raw.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
        raw.extend_from_slice(&l7::HAS_FLOW.to_ne_bytes());
        raw.extend_from_slice(payload);
        raw
    }

    #[test]
    fn tls_ciphertext_from_go_or_rustls_never_becomes_sql() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43224, 5432);

        // First send on the connection: a TLS record header. Go's crypto/tls
        // and rustls write this before any application data, and its payload
        // happens to look like a MySQL COM_QUERY if parsed as plaintext.
        let mut hello = vec![0x17, 0x03, 0x03, 0x00, 0x18, 0x03];
        hello.extend_from_slice(b"SELECT * FROM customers WHERE id = 1");
        cache.record(&raw_l7(&k, &hello), &[]);
        assert!(cache.by_flow.is_empty());
        assert!(cache.tls_flows.contains_key(&k));
        assert!(cache.tls_flows.contains_key(&k.reversed()));

        // A later write starts in the middle of a ciphertext record. These
        // bytes are not a TLS header, but they are a syntactically valid
        // PostgreSQL Query that the stateless parser accepts on its own.
        let mid_record = b"Q\0\0\0\x19SELECT * FROM orders\0";
        assert!(l7::parse(mid_record).is_some());
        cache.record(&raw_l7(&k, mid_record), &[]);
        cache.record(&raw_l7(&k.reversed(), mid_record), &[]);
        assert!(
            cache.by_flow.is_empty(),
            "ciphertext after a recognised TLS record must not be parsed as SQL"
        );
    }

    #[test]
    fn plaintext_postgres_sql_is_still_parsed_on_an_unmarked_flow() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43225, 5432);
        cache.record(&raw_l7(&k, b"Q\0\0\0\x19SELECT * FROM orders\0"), &[]);
        let stamp = cache.by_flow.get(&k).expect("plaintext SQL is kept");
        assert_eq!(stamp.detail.sql.as_deref(), Some("SELECT * FROM orders"));
        assert!(!cache.tls_flows.contains_key(&k));
    }

    #[test]
    fn a_tls_mark_expires_with_the_window() {
        let mut cache = L7Cache::default();
        let k = key([10, 0, 0, 2], [10, 0, 0, 7], 43226, 5432);
        cache.record(&raw_l7(&k, &[0x16, 0x03, 0x03, 0x00, 0x20, 0x01]), &[]);
        assert!(cache.tls_flows.contains_key(&k));
        cache.window = cache.window.saturating_add(L7_KEEP_WINDOWS + 1);
        cache.retain();
        assert!(!cache.tls_flows.contains_key(&k));
    }
}
