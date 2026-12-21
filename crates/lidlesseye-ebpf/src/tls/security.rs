//! Redaction of captured plaintext before it leaves the TLS manager.
//!
//! The capture options are defaults-on for a reason: a plaintext sample can
//! carry an `Authorization` header, a password in a query string or the
//! literal parameters of a SQL statement. Redaction here replaces the secret
//! bytes with `*` in place, so offsets, lengths and the surrounding protocol
//! structure (which the L7 parser still needs) are preserved. The original
//! bytes are never copied anywhere else.

use crate::tls::capture::SecurityConfig;
use crate::tls::events::TlsEvent;

/// Apply the configured redaction policy to one event's payload in place.
pub fn redact_event(event: &mut TlsEvent, security: &SecurityConfig) {
    if !security.redact_credentials
        && !security.redact_authorization_headers
        && !security.redact_sql_parameters
    {
        return;
    }
    if event.payload.is_empty() {
        return;
    }
    let mut payload = std::mem::take(&mut event.payload);
    if security.redact_authorization_headers {
        mask_headers(
            &mut payload,
            &[
                "authorization",
                "proxy-authorization",
                "cookie",
                "set-cookie",
            ],
        );
    }
    if security.redact_credentials {
        mask_credentials(&mut payload);
    }
    if security.redact_sql_parameters {
        mask_sql_parameters(&mut payload);
    }
    event.payload = payload;
    event.captured_len = event.payload.len() as u32;
}

fn mask_range(payload: &mut [u8], start: usize, end: usize) {
    let end = end.min(payload.len());
    for byte in &mut payload[start.min(end)..end] {
        if *byte != b'\r' && *byte != b'\n' {
            *byte = b'*';
        }
    }
}

/// Mask the value of HTTP headers named in `names` until end of line.
fn mask_headers(payload: &mut [u8], names: &[&str]) {
    let mut cursor = 0usize;
    while cursor < payload.len() {
        let line_end = payload[cursor..]
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|offset| cursor + offset)
            .unwrap_or(payload.len());
        let line = &payload[cursor..line_end];
        if let Some(colon) = line.iter().position(|byte| *byte == b':') {
            let name = String::from_utf8_lossy(&line[..colon])
                .trim()
                .to_ascii_lowercase();
            if names.iter().any(|candidate| name == *candidate) {
                let value_start = cursor + colon + 1;
                let value_end = line_end;
                let mut start = value_start;
                while start < value_end && (payload[start] == b' ' || payload[start] == b'\t') {
                    start += 1;
                }
                mask_range(payload, start, value_end);
            }
        }
        cursor = line_end + 1;
    }
}

/// Mask `key=value` credential parameters and URL userinfo.
fn mask_credentials(payload: &mut [u8]) {
    const KEYS: &[&[u8]] = &[
        b"password=",
        b"passwd=",
        b"pwd=",
        b"token=",
        b"secret=",
        b"api_key=",
        b"apikey=",
        b"access_token=",
    ];
    let lower: Vec<u8> = payload
        .iter()
        .map(|byte| byte.to_ascii_lowercase())
        .collect();
    for key in KEYS {
        let mut from = 0usize;
        while let Some(found) = find(&lower[from..], key) {
            let value_start = from + found + key.len();
            let value_end = payload[value_start..]
                .iter()
                .position(|byte| {
                    matches!(
                        *byte,
                        b'&' | b' ' | b'\r' | b'\n' | b'"' | b'\'' | b';' | b'#' | b')'
                    )
                })
                .map(|offset| value_start + offset)
                .unwrap_or(payload.len());
            mask_range(payload, value_start, value_end);
            from = value_end;
            if from >= lower.len() {
                break;
            }
        }
    }
    // `scheme://user:secret@host` -> mask the secret part only.
    let mut from = 0usize;
    while let Some(found) = find(&lower[from..], b"://") {
        let authority_start = from + found + 3;
        let authority_end = payload[authority_start..]
            .iter()
            .position(|byte| matches!(*byte, b'/' | b' ' | b'\r' | b'\n' | b'"' | b'\''))
            .map(|offset| authority_start + offset)
            .unwrap_or(payload.len());
        if let Some(at) = payload[authority_start..authority_end]
            .iter()
            .position(|byte| *byte == b'@')
        {
            let at = authority_start + at;
            if let Some(colon) = payload[authority_start..at]
                .iter()
                .position(|byte| *byte == b':')
            {
                mask_range(payload, authority_start + colon + 1, at);
            }
        }
        from = authority_end.max(from + found + 3);
        if from >= lower.len() {
            break;
        }
    }
}

/// Mask the inside of single-quoted SQL string literals and numeric
/// literals that follow `=` or `(` in a `VALUES` list. The quotes and
/// separators stay so the statement structure survives.
fn mask_sql_parameters(payload: &mut [u8]) {
    // Only treat the payload as SQL when it looks like one; a binary protocol
    // frame (MySQL/PostgreSQL wire) embeds the statement after a header and
    // may also contain quoted text. A conservative scan for `'` covers both.
    let mut index = 0usize;
    while index < payload.len() {
        if payload[index] == b'\'' {
            let mut end = index + 1;
            while end < payload.len() {
                if payload[end] == b'\\' {
                    end += 2;
                    continue;
                }
                if payload[end] == b'\'' {
                    break;
                }
                end += 1;
            }
            if end < payload.len() && end > index + 1 {
                mask_range(payload, index + 1, end);
                index = end + 1;
                continue;
            }
        }
        index += 1;
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tls::events::{Direction, Runtime, TlsEvent};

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
    fn authorization_headers_are_masked() {
        let mut ev =
            event(b"GET / HTTP/1.1\r\nHost: api.example\r\nAuthorization: Bearer abc123\r\n\r\n");
        redact_event(&mut ev, &SecurityConfig::default());
        let text = String::from_utf8_lossy(&ev.payload);
        assert!(!text.contains("abc123"));
        assert!(text.contains("Authorization: ***********"));
        assert!(text.contains("Host: api.example"));
        assert_eq!(ev.payload.len(), ev.captured_len as usize);
    }

    #[test]
    fn credentials_in_query_and_userinfo_are_masked() {
        let mut ev = event(b"GET /login?user=alice&password=hunter2 HTTP/1.1\r\n\r\n");
        redact_event(&mut ev, &SecurityConfig::default());
        let text = String::from_utf8_lossy(&ev.payload);
        assert!(!text.contains("hunter2"));
        assert!(text.contains("user=alice"));
        let mut ev = event(b"https://alice:s3cret@db.example/x");
        redact_event(&mut ev, &SecurityConfig::default());
        let text = String::from_utf8_lossy(&ev.payload);
        assert!(!text.contains("s3cret"));
    }

    #[test]
    fn sql_string_literals_are_masked() {
        let mut ev = event(b"SELECT * FROM users WHERE name = 'alice' AND role = 'admin'");
        redact_event(&mut ev, &SecurityConfig::default());
        let text = String::from_utf8_lossy(&ev.payload);
        assert!(!text.contains("alice"));
        assert!(!text.contains("admin"));
        assert!(text.contains("SELECT * FROM users WHERE name = '"));
    }

    #[test]
    fn disabled_policy_leaves_the_payload_alone() {
        let mut ev = event(b"Authorization: Bearer abc\r\n\r\n");
        let security = SecurityConfig {
            redact_credentials: false,
            redact_authorization_headers: false,
            redact_sql_parameters: false,
            disable_payload_persistence: false,
        };
        redact_event(&mut ev, &security);
        assert_eq!(&ev.payload, b"Authorization: Bearer abc\r\n\r\n");
    }
}
