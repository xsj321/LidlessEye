//! The unified TLS event ABI.
//!
//! Every adapter emits one `struct tls_event` (see `bpf/tls.bpf.c`) into the
//! same ring buffer. The layout is fixed and little-endian on the wire is
//! avoided entirely: the record is native-endian, matching the machine that
//! runs both sides, and the decoder checks the lengths it reads.

use std::sync::atomic::{AtomicU64, Ordering};

/// Bytes of plaintext one event can carry. Mirrors `TLS_SAMPLE`.
pub const SAMPLE: usize = 2048;

/// Fixed header before the payload: timestamp (8) + pid/tid/runtime/direction
/// (16) + tls_object/socket_cookie/cgroup (24) + fd/flags (8) + lengths (8).
pub const HEADER: usize = 64;

/// A payload longer than `max_payload` was cut to the captured length.
pub const FLAG_TRUNCATED: u32 = 1;

/// Which TLS implementation produced the event. Unknown values are kept as a
/// raw number and reported as `Other`, never guessed into a known runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Runtime {
    OpenSsl,
    BoringSsl,
    LibreSsl,
    GoTls,
    Rustls,
    GnuTls,
    Nss,
    WolfSsl,
    MbedTls,
    AwsLc,
    Other(u32),
}

impl Runtime {
    pub fn from_wire(value: u32) -> Self {
        match value {
            1 => Runtime::OpenSsl,
            2 => Runtime::BoringSsl,
            3 => Runtime::LibreSsl,
            4 => Runtime::GoTls,
            5 => Runtime::Rustls,
            6 => Runtime::GnuTls,
            7 => Runtime::Nss,
            8 => Runtime::WolfSsl,
            9 => Runtime::MbedTls,
            10 => Runtime::AwsLc,
            other => Runtime::Other(other),
        }
    }

    pub fn to_wire(self) -> u32 {
        match self {
            Runtime::OpenSsl => 1,
            Runtime::BoringSsl => 2,
            Runtime::LibreSsl => 3,
            Runtime::GoTls => 4,
            Runtime::Rustls => 5,
            Runtime::GnuTls => 6,
            Runtime::Nss => 7,
            Runtime::WolfSsl => 8,
            Runtime::MbedTls => 9,
            Runtime::AwsLc => 10,
            Runtime::Other(value) => value,
        }
    }
}

/// Traffic direction relative to the observed process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Outbound,
    Inbound,
}

/// One decoded plaintext event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TlsEvent {
    pub timestamp_ns: u64,
    /// Process ID in the collector's /proc view.
    pub pid: u32,
    /// Kernel thread ID in the initial PID namespace.
    pub tid: u32,
    pub runtime: Runtime,
    pub direction: Direction,
    pub tls_object: u64,
    pub socket_cookie: u64,
    pub cgroup: u64,
    /// Application file descriptor when the runtime exposes one, `-1` otherwise.
    pub fd: i32,
    pub flags: u32,
    pub captured_len: u32,
    pub original_len: u32,
    pub payload: Vec<u8>,
}

impl TlsEvent {
    pub fn truncated(&self) -> bool {
        self.flags & FLAG_TRUNCATED != 0
    }
}

/// Decode one ring-buffer record. Returns `None` for a record whose declared
/// length does not fit the record or exceeds the sample bound.
pub fn decode(raw: &[u8]) -> Option<TlsEvent> {
    if raw.len() < HEADER {
        return None;
    }
    let timestamp_ns = u64::from_ne_bytes(raw[0..8].try_into().ok()?);
    let pid = u32::from_ne_bytes(raw[8..12].try_into().ok()?);
    let tid = u32::from_ne_bytes(raw[12..16].try_into().ok()?);
    let runtime = Runtime::from_wire(u32::from_ne_bytes(raw[16..20].try_into().ok()?));
    let direction = match u32::from_ne_bytes(raw[20..24].try_into().ok()?) {
        0 => Direction::Outbound,
        1 => Direction::Inbound,
        _ => return None,
    };
    let tls_object = u64::from_ne_bytes(raw[24..32].try_into().ok()?);
    let socket_cookie = u64::from_ne_bytes(raw[32..40].try_into().ok()?);
    let cgroup = u64::from_ne_bytes(raw[40..48].try_into().ok()?);
    let fd = i32::from_ne_bytes(raw[48..52].try_into().ok()?);
    let flags = u32::from_ne_bytes(raw[52..56].try_into().ok()?);
    let captured_len = u32::from_ne_bytes(raw[56..60].try_into().ok()?);
    let original_len = u32::from_ne_bytes(raw[60..64].try_into().ok()?);
    let captured = captured_len as usize;
    if captured == 0 || captured > SAMPLE || HEADER + captured > raw.len() {
        return None;
    }
    if original_len < captured_len {
        return None;
    }
    Some(TlsEvent {
        timestamp_ns,
        pid,
        tid,
        runtime,
        direction,
        tls_object,
        socket_cookie,
        cgroup,
        fd,
        flags,
        captured_len,
        original_len,
        payload: raw[HEADER..HEADER + captured].to_vec(),
    })
}

/// Encode an event into the wire layout. Used by tests and by any future
/// non-eBPF adapter that feeds the same pipeline.
pub fn encode(event: &TlsEvent) -> Vec<u8> {
    let captured = event.payload.len().min(SAMPLE);
    let mut raw = vec![0u8; HEADER + captured];
    raw[0..8].copy_from_slice(&event.timestamp_ns.to_ne_bytes());
    raw[8..12].copy_from_slice(&event.pid.to_ne_bytes());
    raw[12..16].copy_from_slice(&event.tid.to_ne_bytes());
    raw[16..20].copy_from_slice(&event.runtime.to_wire().to_ne_bytes());
    let direction = match event.direction {
        Direction::Outbound => 0u32,
        Direction::Inbound => 1u32,
    };
    raw[20..24].copy_from_slice(&direction.to_ne_bytes());
    raw[24..32].copy_from_slice(&event.tls_object.to_ne_bytes());
    raw[32..40].copy_from_slice(&event.socket_cookie.to_ne_bytes());
    raw[40..48].copy_from_slice(&event.cgroup.to_ne_bytes());
    raw[48..52].copy_from_slice(&event.fd.to_ne_bytes());
    raw[52..56].copy_from_slice(&event.flags.to_ne_bytes());
    raw[56..60].copy_from_slice(&(captured as u32).to_ne_bytes());
    raw[60..64].copy_from_slice(&event.original_len.to_ne_bytes());
    raw[HEADER..].copy_from_slice(&event.payload[..captured]);
    raw
}

/// Counters the user-space pipeline keeps for diagnostics.
#[derive(Debug, Default)]
pub struct EventStats {
    pub captured_events: AtomicU64,
    pub captured_bytes: AtomicU64,
    pub truncated_events: AtomicU64,
    /// Events the kernel dropped because the ring buffer was full.
    pub dropped_events: AtomicU64,
    /// Reads of the caller's buffer that faulted and emitted nothing.
    pub read_failures: AtomicU64,
    /// Records that did not decode as the unified format.
    pub invalid_records: AtomicU64,
}

impl EventStats {
    pub fn snapshot(&self) -> EventStatsSnapshot {
        EventStatsSnapshot {
            captured_events: self.captured_events.load(Ordering::Relaxed),
            captured_bytes: self.captured_bytes.load(Ordering::Relaxed),
            truncated_events: self.truncated_events.load(Ordering::Relaxed),
            dropped_events: self.dropped_events.load(Ordering::Relaxed),
            read_failures: self.read_failures.load(Ordering::Relaxed),
            invalid_records: self.invalid_records.load(Ordering::Relaxed),
        }
    }
}

/// Point-in-time copy of [`EventStats`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EventStatsSnapshot {
    pub captured_events: u64,
    pub captured_bytes: u64,
    pub truncated_events: u64,
    pub dropped_events: u64,
    pub read_failures: u64,
    pub invalid_records: u64,
}

/// Record an event that made it through the decoder.
pub fn account(stats: &EventStats, event: &TlsEvent) {
    stats.captured_events.fetch_add(1, Ordering::Relaxed);
    stats
        .captured_bytes
        .fetch_add(event.payload.len() as u64, Ordering::Relaxed);
    if event.truncated() {
        stats.truncated_events.fetch_add(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_event() -> TlsEvent {
        TlsEvent {
            timestamp_ns: 42,
            pid: 100,
            tid: 101,
            runtime: Runtime::OpenSsl,
            direction: Direction::Outbound,
            tls_object: 0xdead_beef,
            socket_cookie: 0,
            cgroup: 7,
            fd: 9,
            flags: 0,
            captured_len: 5,
            original_len: 5,
            payload: b"hello".to_vec(),
        }
    }

    #[test]
    fn an_event_round_trips_through_the_wire_layout() {
        let event = sample_event();
        let raw = encode(&event);
        let decoded = decode(&raw).expect("well-formed record");
        assert_eq!(decoded, event);
    }

    #[test]
    fn truncated_events_keep_both_lengths() {
        let mut event = sample_event();
        event.flags = FLAG_TRUNCATED;
        event.captured_len = 5;
        event.original_len = 4096;
        let decoded = decode(&encode(&event)).expect("well-formed record");
        assert!(decoded.truncated());
        assert_eq!(decoded.captured_len, 5);
        assert_eq!(decoded.original_len, 4096);
    }

    #[test]
    fn a_record_with_a_bad_length_is_rejected() {
        let event = sample_event();
        let mut raw = encode(&event);
        raw[56..60].copy_from_slice(&(SAMPLE as u32 + 1).to_ne_bytes());
        assert!(decode(&raw).is_none());
        let mut raw = encode(&event);
        raw[60..64].copy_from_slice(&1u32.to_ne_bytes());
        assert!(decode(&raw).is_none());
    }

    #[test]
    fn an_unknown_runtime_is_preserved_not_guessed() {
        assert_eq!(Runtime::from_wire(99), Runtime::Other(99));
        assert_eq!(Runtime::Other(99).to_wire(), 99);
    }

    #[test]
    fn the_bpf_source_agrees_with_the_header_layout() {
        let source = include_str!("../../bpf/tls.bpf.c");
        assert!(source.contains(&format!("#define TLS_SAMPLE {SAMPLE}")));
        assert!(source.contains(&format!("HEADER is {HEADER} bytes")));
        // Field order in the C struct is what the decoder offsets assume.
        // Comments, preprocessor lines and braces are not fields; a field may
        // span several lines (`__u8 payload[TLS_SAMPLE];`), so the struct body
        // is split on semicolons and the declared name taken from each
        // declaration's tail.
        let struct_start = source.find("struct tls_event {").expect("struct tls_event");
        let body_start = struct_start + "struct tls_event {".len();
        let struct_end = source[body_start..]
            .find("};")
            .map(|offset| body_start + offset)
            .expect("end of struct tls_event");
        let body: String = source[body_start..struct_end]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join(" ");
        let fields: Vec<&str> = body
            .split(';')
            .filter_map(|declaration| {
                let declaration = declaration.trim();
                if declaration.is_empty() {
                    return None;
                }
                let token = declaration
                    .split(|c: char| c.is_whitespace() || c == '*')
                    .rfind(|token| !token.is_empty())?;
                // An array declarator is written `name[size]`; the field name
                // is the part before the bracket.
                Some(token.split('[').next().unwrap_or(token))
            })
            .collect();
        assert_eq!(
            fields,
            [
                "timestamp_ns",
                "pid",
                "tid",
                "runtime",
                "direction",
                "tls_object",
                "socket_cookie",
                "cgroup",
                "fd",
                "flags",
                "captured_len",
                "original_len",
                "payload",
            ]
        );
    }
}
