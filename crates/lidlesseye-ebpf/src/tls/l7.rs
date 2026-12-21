//! Bridge from unified TLS plaintext events into the existing protocol
//! parsers, and the gate that keeps TLS ciphertext out of them.
//!
//! The TLS subsystem emits *application plaintext*: the bytes an application
//! passed to `SSL_write`/`SSL_write_ex` or received from `SSL_read`/`SSL_read_ex`
//! before or after the TLS record layer. Those bytes can be parsed exactly like
//! the plaintext samples the kernel probes emit for unencrypted connections.
//!
//! Two things must not happen, and both are enforced here rather than trusted
//! to every caller:
//!
//! 1. **Ciphertext is not plaintext.** If a sample begins with a TLS record
//!    header (`0x14` change_cipher_spec, `0x15` alert, `0x16` handshake,
//!    `0x17` application_data, `0x18` heartbeat) followed by a plausible
//!    version (`0x03 0x00`..`0x03 0x04`) and a length that fits the sample,
//!    it is a TLS record, not application data, and is never fed to the
//!    HTTP/SQL parsers. This is the gate the old plaintext-only probes lacked:
//!    without it, an HTTP parser could "recognise" a `Host:` inside ciphertext
//!    and report garbage as a protocol.
//! 2. **Only captured plaintext is reported.** A truncated sample is parsed
//!    for what it contains, never extended with guessed bytes.

use crate::l7::{self, Detail};
use crate::tls::events::{Direction, TlsEvent};

/// TLS record content types that can begin a record on the wire.
const RECORD_CHANGE_CIPHER_SPEC: u8 = 0x14;
const RECORD_ALERT: u8 = 0x15;
const RECORD_HANDSHAKE: u8 = 0x16;
const RECORD_APPLICATION_DATA: u8 = 0x17;
const RECORD_HEARTBEAT: u8 = 0x18;

/// TLS record header length: type (1) + version (2) + length (2).
pub const TLS_RECORD_HEADER: usize = 5;

/// Whether `payload` begins with what looks like a TLS record header.
///
/// The check is deliberately structural rather than a guess at "binary data":
/// a record type byte in `0x14..=0x18`, a major version of `0x03` with a
/// minor in `0x00..=0x04`, and a declared length no larger than the maximum
/// TLS record payload (16384 + 2048 expansion). A short sample that starts
/// like this is ciphertext or a handshake, not an application protocol, and
/// must not be parsed as one.
pub fn looks_like_tls_record(payload: &[u8]) -> bool {
    if payload.len() < TLS_RECORD_HEADER {
        return false;
    }
    let content_type = payload[0];
    if !matches!(
        content_type,
        RECORD_CHANGE_CIPHER_SPEC
            | RECORD_ALERT
            | RECORD_HANDSHAKE
            | RECORD_APPLICATION_DATA
            | RECORD_HEARTBEAT
    ) {
        return false;
    }
    if payload[1] != 0x03 || payload[2] > 0x04 {
        return false;
    }
    let declared = u16::from_be_bytes([payload[3], payload[4]]) as usize;
    declared <= 16384 + 2048
}

/// What one TLS event contributes to the protocol view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    pub detail: Detail,
    pub direction: Direction,
    /// Bytes of the captured sample that were fed to the parser. May be less
    /// than `event.captured_len` when the sample was truncated.
    pub parsed_len: usize,
}

/// Parse the plaintext of one TLS event, if it carries any protocol the
/// existing parsers understand.
///
/// Returns `None` for ciphertext/TLS records, for empty payloads and for
/// plaintext that names no known protocol. A `Some` always comes from bytes
/// the application actually exchanged, never from a guess.
pub fn observe(event: &TlsEvent) -> Option<Observation> {
    if event.payload.is_empty() {
        return None;
    }
    if looks_like_tls_record(&event.payload) {
        return None;
    }
    // Only the captured bytes are parsed. The parser already tolerates a
    // truncated sample (it returns a partial host/statement when one fits).
    let detail = l7::parse(&event.payload)?;
    Some(Observation {
        detail,
        direction: event.direction,
        parsed_len: event.payload.len(),
    })
}

/// Extract the host a TLS event names, if any.
pub fn host(event: &TlsEvent) -> Option<String> {
    observe(event).and_then(|observation| observation.detail.host)
}

/// Extract the SQL statement a TLS event carries, if any.
pub fn sql(event: &TlsEvent) -> Option<String> {
    observe(event).and_then(|observation| observation.detail.sql)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tls::events::Runtime;

    fn event(payload: &[u8]) -> TlsEvent {
        TlsEvent {
            timestamp_ns: 0,
            pid: 1,
            tid: 1,
            runtime: Runtime::OpenSsl,
            direction: Direction::Outbound,
            tls_object: 1,
            socket_cookie: 0,
            cgroup: 1,
            fd: 3,
            flags: 0,
            captured_len: payload.len() as u32,
            original_len: payload.len() as u32,
            payload: payload.to_vec(),
        }
    }

    #[test]
    fn a_tls_handshake_is_not_plaintext() {
        // ClientHello record: handshake, TLS 1.0 record version, 0x0100 bytes.
        let hello = [0x16, 0x03, 0x01, 0x01, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03];
        assert!(looks_like_tls_record(&hello));
        assert!(observe(&event(&hello)).is_none());
    }

    #[test]
    fn an_application_data_record_is_not_parsed_as_http() {
        // A TLS application_data record whose ciphertext happens to contain an
        // HTTP-looking string must not be reported as an HTTP request.
        let mut record = vec![0x17, 0x03, 0x03, 0x00, 0x20];
        record.extend_from_slice(b"GET / HTTP/1.1\r\nHost: real.example\r\n\r\n");
        assert!(looks_like_tls_record(&record));
        assert!(observe(&event(&record)).is_none());
    }

    #[test]
    fn captured_plaintext_http_is_parsed() {
        let payload = b"GET /api HTTP/1.1\r\nHost: api.example\r\n\r\n";
        let observation = observe(&event(payload)).expect("plaintext HTTP");
        assert_eq!(observation.detail.host.as_deref(), Some("api.example"));
        assert_eq!(observation.parsed_len, payload.len());
    }

    #[test]
    fn captured_plaintext_sql_is_parsed() {
        // MySQL COM_QUERY: 3-byte little-endian length, sequence id, command.
        let sql = b"SELECT 1";
        let mut packet = vec![sql.len() as u8 + 1, 0, 0, 0, 0x03];
        packet.extend_from_slice(sql);
        let observation = observe(&event(&packet)).expect("plaintext SQL");
        assert_eq!(observation.detail.sql.as_deref(), Some("SELECT 1"));
    }

    #[test]
    fn a_record_header_needs_a_plausible_version() {
        assert!(!looks_like_tls_record(&[0x16, 0x03, 0x09, 0x00, 0x10]));
        assert!(!looks_like_tls_record(&[0x16, 0x03, 0x01]));
        assert!(looks_like_tls_record(&[0x17, 0x03, 0x03, 0x00, 0x10]));
    }

    #[test]
    fn empty_payloads_are_ignored() {
        assert!(observe(&event(&[])).is_none());
    }
}
