//! Parsing of the payload samples the probes emit.
//!
//! The kernel decides only that a write is worth shipping — a request line, a
//! database command, a query — and copies its first [`SAMPLE`] bytes into a
//! perf ring buffer. Everything that turns those bytes into a host name or a
//! statement happens here, which is why adding a protocol costs a function
//! rather than a slice of the verifier's instruction budget.
//!
//! HTTP/1.x, the HTTP/2 preface, MySQL and PostgreSQL statements, and
//! signatures for several other application protocols are recognised here.
//! HTTP/2 header decoding requires connection state and is not performed here.

use lidlesseye_core::servicemap::protocol;

/// Bytes of a write the probe copies. Mirrors `L7_SAMPLE` in `net.bpf.c`.
///
/// This is the reach of the reader, not a buffer size to tune: a `Host:` past
/// this many bytes is outside the sample and cannot be reported. It was 256,
/// which a browser request with a cookie exceeds before it names a host.
pub const SAMPLE: usize = 2048;

/// Fixed part of `struct l7_event`: `flow_key` (40) + cgroup (8) + len (4) +
/// flags (4).
pub const HEADER: usize = 56;

/// `flags & HAS_FLOW`: the sample carries the connection it belongs to.
pub const HAS_FLOW: u32 = 1;

/// Longest host name and statement kept for display. Anything longer is cut
/// and marked, because the panel shows one line of context.
const MAX_HOST: usize = 128;
const MAX_SQL: usize = 200;

/// The parsed value of one sample.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Detail {
    /// Application protocol the payload was recognised as.
    pub protocol: u32,
    /// `Host:` header of an HTTP request.
    pub host: Option<String>,
    /// Statement carried by a database command.
    pub sql: Option<String>,
}

/// One protocol parser's reading of the sample. `complete` distinguishes a
/// whole packet/message from a prefix cut by the probe sample or a TCP write.
#[derive(Debug)]
struct SqlMatch {
    protocol: u32,
    sql: String,
    complete: bool,
}

/// One decoded ring-buffer record.
#[derive(Debug, Clone)]
pub struct Sample<'a> {
    /// The connection the sample belongs to, as the kernel's raw key. `None`
    /// for a TLS sample, which has no socket to key on.
    pub flow: Option<[u8; 40]>,
    /// Cgroup of the writing task; zero when the probe could not read one.
    pub cgroup: u64,
    pub payload: &'a [u8],
}

/// Decode one record from the ring buffer.
///
/// The kernel pads a sample up to its alignment, so `raw` may be longer than
/// [`HEADER`] + [`SAMPLE`]; only the declared length is used.
pub fn decode(raw: &[u8]) -> Option<Sample<'_>> {
    if raw.len() < HEADER {
        return None;
    }
    let len = u32::from_ne_bytes(raw[48..52].try_into().ok()?) as usize;
    if len == 0 || len > SAMPLE || HEADER + len > raw.len() {
        return None;
    }
    let flags = u32::from_ne_bytes(raw[52..56].try_into().ok()?);
    let flow = if flags & HAS_FLOW != 0 {
        Some(raw[..40].try_into().ok()?)
    } else {
        None
    };
    Some(Sample {
        flow,
        cgroup: u64::from_ne_bytes(raw[40..48].try_into().ok()?),
        payload: &raw[HEADER..HEADER + len],
    })
}

/// Extract what the payload says, if anything.
pub fn parse(payload: &[u8]) -> Option<Detail> {
    // A TLS record is ciphertext or a handshake, never an application
    // message. Go and Rust clients do their own TLS, so their writes reach
    // this parser directly without a TLS uprobe and without any plaintext.
    // A record whose length bytes happen to line up with a MySQL packet (or a
    // slice cut mid-record that starts with `Q`/`P`) must not become SQL.
    if crate::tls::l7::looks_like_tls_record(payload) {
        return None;
    }
    if payload.len() < 8 {
        return None;
    }
    if is_http_request(payload) {
        return Some(Detail {
            protocol: protocol::HTTP,
            host: http_host(payload),
            sql: None,
        });
    }
    // A response carries no Host, but recognising it is what names the
    // protocol of a server-side flow: the kernel no longer classifies, and an
    // accepted socket only ever sends responses.
    if is_http2_preface(payload) {
        return Some(Detail {
            protocol: protocol::HTTP2,
            host: None,
            sql: None,
        });
    }
    if payload.starts_with(b"HTTP/1.") {
        return Some(Detail {
            protocol: protocol::HTTP,
            host: None,
            sql: None,
        });
    }
    if let Some(protocol) = other_protocol(payload) {
        return Some(Detail {
            protocol,
            host: None,
            sql: None,
        });
    }
    // A PostgreSQL `Parse` with a 22-byte message has the header
    // `P 00 00 00 16`: little-endian MySQL sees a sequence of 0 and
    // COM_STMT_PREPARE (0x16), then reads the statement name after it as SQL.
    // A PostgreSQL `QUERY` whose length ends in 0x16 collides the same way.
    // A real MySQL packet whose payload length ends in 0x50/0x51 starts with
    // `P`/`Q` too, so classify from both readings instead of blindly swapping
    // their order. The PostgreSQL parser is strict about frame structure and
    // C-string boundaries; when both readings succeed, the PostgreSQL one wins
    // unless the MySQL packet is complete and the PostgreSQL one is still cut.
    let mysql = mysql_sql(payload);
    let pg = pg_sql(payload);
    let matched = match (mysql, pg) {
        (Some(mysql), Some(pg)) if pg.complete || !mysql.complete => pg,
        (Some(mysql), _) => mysql,
        (None, Some(pg)) => pg,
        (None, None) => return None,
    };
    Some(Detail {
        protocol: matched.protocol,
        host: None,
        sql: Some(matched.sql),
    })
}

/// Recognise complete protocol signatures in application plaintext, including
/// TLS samples that never reach the kernel's socket-level classifier.
fn other_protocol(p: &[u8]) -> Option<u32> {
    // RESP arrays must begin with a bulk string containing a command.
    if p.starts_with(b"*") {
        let mut lines = p.split(|&b| b == b'\n');
        let count = lines.next()?.strip_prefix(b"*")?.strip_suffix(b"\r")?;
        let count = std::str::from_utf8(count).ok()?.parse::<usize>().ok()?;
        let size = lines.next()?.strip_prefix(b"$")?.strip_suffix(b"\r")?;
        let size = std::str::from_utf8(size).ok()?.parse::<usize>().ok()?;
        let command = lines.next()?.strip_suffix(b"\r")?;
        if count > 0
            && (1..=32).contains(&size)
            && command.len() == size
            && command
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
        {
            return Some(protocol::REDIS);
        }
    }
    // The text protocol's command line ends with CRLF.
    if let Some(end) = p.windows(2).position(|w| w == b"\r\n") {
        let verb = p[..end].split(|&b| b == b' ').next()?;
        const VERBS: &[&[u8]] = &[
            b"get", b"gets", b"set", b"add", b"replace", b"append", b"prepend", b"cas", b"delete",
            b"incr", b"decr", b"stats", b"version",
        ];
        if VERBS.contains(&verb) {
            return Some(protocol::MEMCACHED);
        }
    }
    if p.len() >= 9 && matches!(p[0], 4 | 5) && p[1] & !0x0f == 0 {
        let size = u32::from_be_bytes(p[5..9].try_into().ok()?) as usize;
        if size > 0
            && size <= 256 * 1024 * 1024
            && matches!(p[4], 1 | 2 | 3 | 5 | 7 | 9 | 10 | 11 | 13 | 15)
        {
            return Some(protocol::CASSANDRA);
        }
    }
    if p.len() >= 21 {
        let size = u32::from_le_bytes(p[..4].try_into().ok()?) as usize;
        let opcode = u32::from_le_bytes(p[12..16].try_into().ok()?);
        if (21..=48 * 1024 * 1024).contains(&size) && opcode == 2013 && p[20] <= 1 {
            return Some(protocol::MONGODB);
        }
    }
    // ClickHouse native Hello starts with packet type zero and the client name.
    if p.len() >= 12 && p[0] == 0 {
        let name_len = usize::from(p[1]);
        if (1..=64).contains(&name_len)
            && p.len() >= 2 + name_len
            && p[2..2 + name_len].starts_with(b"ClickHouse")
        {
            return Some(protocol::CLICKHOUSE);
        }
    }
    if p.len() >= 14 {
        let size = u32::from_be_bytes(p[..4].try_into().ok()?) as usize;
        if (10..=100 * 1024 * 1024).contains(&size) {
            // Kafka request header: API key, version, correlation ID, client ID.
            let api = u16::from_be_bytes([p[4], p[5]]);
            let version = u16::from_be_bytes([p[6], p[7]]);
            let client_len = usize::from(u16::from_be_bytes([p[12], p[13]]));
            if api <= 67
                && version <= 20
                && (1..=128).contains(&client_len)
                && p.len() >= 14 + client_len
                && size >= 10 + client_len
                && p[14..14 + client_len].iter().all(|b| b.is_ascii_graphic())
            {
                return Some(protocol::KAFKA);
            }
            // ZooKeeper request header: xid followed by a signed opcode.
            let xid = i32::from_be_bytes(p[4..8].try_into().ok()?);
            let opcode = i32::from_be_bytes(p[8..12].try_into().ok()?);
            // Ordinary request headers overlap Kafka headers. Restrict this
            // signature to distinctive ZooKeeper control messages.
            if (matches!(xid, -1 | -2) || matches!(opcode, 100 | 101))
                && matches!(opcode, 1..=21 | -11 | 100 | 101 | -1)
                && size + 4 <= p.len()
            {
                return Some(protocol::ZOOKEEPER);
            }
        }
    }
    // DNS over TCP has a two-byte length followed by a DNS header and question.
    if p.len() >= 19 {
        let size = usize::from(u16::from_be_bytes([p[0], p[1]]));
        let flags = u16::from_be_bytes([p[4], p[5]]);
        let questions = u16::from_be_bytes([p[6], p[7]]);
        if size >= 17 && size + 2 <= p.len() && flags & 0x780f == 0 && questions == 1 {
            let mut pos = 14;
            let mut labels = 0;
            while pos < size + 2 && p[pos] != 0 && p[pos] <= 63 {
                let len = usize::from(p[pos]);
                if pos + 1 + len > size + 2 {
                    break;
                }
                pos += 1 + len;
                labels += 1;
            }
            if labels > 0 && pos + 5 <= size + 2 && p[pos] == 0 {
                let qtype = u16::from_be_bytes([p[pos + 1], p[pos + 2]]);
                let qclass = u16::from_be_bytes([p[pos + 3], p[pos + 4]]);
                if qtype != 0 && qclass == 1 {
                    return Some(protocol::DNS);
                }
            }
        }
    }
    None
}

/// A request line is the only place the client's intent can be read; matching
/// the method keeps a response or a chunked body from being mistaken for one.
pub(crate) fn is_http_request(payload: &[u8]) -> bool {
    const METHODS: [&[u8]; 7] = [
        b"GET ",
        b"POST ",
        b"PUT ",
        b"HEAD ",
        b"DELETE ",
        b"OPTIONS ",
        b"PATCH ",
    ];
    METHODS.iter().any(|method| payload.starts_with(method))
}

/// The HTTP/2 connection preface starts with `P`, so a plain `P` prefix check
/// would misread it as a PostgreSQL Parse and surface the frames after its
/// first NUL as binary SQL text. Name it before any database parser sees it.
fn is_http2_preface(payload: &[u8]) -> bool {
    payload.starts_with(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
}

fn http_host(payload: &[u8]) -> Option<String> {
    // Only the header block: a body may contain the word "Host:" as data.
    let terminator = payload.windows(4).position(|window| window == b"\r\n\r\n");
    let head_end = terminator.unwrap_or(payload.len());
    // The sample is the first SAMPLE bytes of a write, so the header block can
    // end in the middle of a value. A half-read value is worse than none: the
    // probe used to fold a long write modulo the sample size, and `www.sda`
    // is what a reader saw for a host that was really `www.sdasdsad.com`.
    // When the block is unterminated the last line is therefore dropped — it
    // may be cut anywhere, including after the colon.
    let complete = terminator.is_some();
    let mut lines: Vec<&[u8]> = payload[..head_end].split(|&byte| byte == b'\n').collect();
    if !complete && lines.last().is_some_and(|line| !line.ends_with(b"\r")) {
        lines.pop();
    }
    for line in lines {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|&byte| byte == b':') else {
            continue;
        };
        if line[..colon].eq_ignore_ascii_case(b"host") {
            let value = trim_ascii(&line[colon + 1..]);
            if value.is_empty() {
                return None;
            }
            return Some(clip(value, MAX_HOST));
        }
    }
    None
}

/// MySQL packets are `length(3) + sequence(1) + command + body`. A write can
/// hold several of them, so walk the chain until one carries a statement.
fn mysql_sql(payload: &[u8]) -> Option<SqlMatch> {
    let mut rest = payload;
    for _ in 0..4 {
        if rest.len() < 5 || rest[3] != 0 {
            return None;
        }
        let length = usize::from(rest[0]) | usize::from(rest[1]) << 8 | usize::from(rest[2]) << 16;
        if length == 0 {
            return None;
        }
        let packet_end = 4 + length;
        let truncated = packet_end > rest.len();
        let end = packet_end.min(rest.len());
        // COM_QUERY carries the text directly; COM_STMT_PREPARE carries the
        // statement a driver wants a handle for. Both are what a client sends.
        if (rest[4] == 0x03 || rest[4] == 0x16) && end > 5 {
            let body = &rest[5..end];
            if !looks_like_sql_text(body) {
                return None;
            }
            let sql = sql_text(body, truncated);
            if !sql.is_empty() {
                return Some(SqlMatch {
                    protocol: protocol::MYSQL,
                    sql,
                    complete: !truncated,
                });
            }
        }
        if truncated || packet_end >= rest.len() {
            return None;
        }
        rest = &rest[packet_end..];
    }
    None
}

/// PostgreSQL messages are `type(1) + length(4, big endian, self-inclusive)`.
/// `Q` is a simple query and carries the statement from byte 5. `P` is a
/// Parse whose body is `statement-name\0 query\0`; the prepared statement text
/// is the part that names tables and columns.
fn pg_sql(payload: &[u8]) -> Option<SqlMatch> {
    let mut rest = payload;
    for _ in 0..4 {
        if rest.len() < 5 {
            return None;
        }
        let length = u32::from_be_bytes([rest[1], rest[2], rest[3], rest[4]]) as usize;
        // A PostgreSQL message is capped by the protocol's 1 GiB packet limit.
        // Without this check any TLS payload beginning with `P` (notably the
        // HTTP/2 preface, `PRI * HTTP/2.0`) looks like a huge truncated Parse,
        // and the first NUL inside the following binary frames becomes "SQL".
        let minimum = if rest[0] == b'P' { 8 } else { 5 };
        if !(minimum..=1 << 30).contains(&length) {
            return None;
        }
        let declared_end = 1 + length;
        let complete = declared_end <= rest.len();
        let end = declared_end.min(rest.len());
        let body = &rest[5..end];
        // Only a shortfall of more than one byte means the statement itself
        // was cut: TCP is free to split a message exactly before the NUL.
        let cut = declared_end > rest.len() + 1;
        let sql = match rest[0] {
            b'Q' => Some(postgres_query_sql(body, complete, cut)?),
            b'P' => Some(postgres_parse_sql(body, complete, cut)?),
            _ => None,
        };
        if let Some(sql) = sql
            && !sql.is_empty()
        {
            return Some(SqlMatch {
                protocol: protocol::POSTGRES,
                sql,
                complete,
            });
        }
        if !complete || end >= rest.len() {
            return None;
        }
        rest = &rest[end..];
    }
    None
}

/// A PostgreSQL `Query` body is one C string. In a complete message the NUL
/// must close the body exactly; accepting a short prefix from a different
/// protocol would turn its header bytes into a statement.
fn postgres_query_sql(body: &[u8], complete: bool, cut: bool) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    if complete {
        let text = body.strip_suffix(&[0])?;
        if text.contains(&0) || !looks_like_sql_text(text) {
            return None;
        }
        let sql = sql_text(text, false);
        return (!sql.is_empty()).then_some(sql);
    }
    // A split write may not have reached the terminator yet. A NUL before the
    // declared end would mean the frame length itself is wrong.
    if body.contains(&0) || !looks_like_sql_text(body) {
        return None;
    }
    let sql = sql_text(body, cut);
    (!sql.is_empty()).then_some(sql)
}

/// A PostgreSQL `Parse` body is `statement-name NUL query NUL` followed by an
/// int16 parameter count and one 32-bit parameter type per count. The name is
/// not SQL: skip it before reading the query, and require both C strings to be
/// properly bounded when the whole frame is present.
fn postgres_parse_sql(body: &[u8], complete: bool, cut: bool) -> Option<String> {
    let name_end = body.iter().position(|&byte| byte == 0)?;
    let query_start = name_end + 1;
    if query_start >= body.len() {
        return None;
    }
    let query_rest = &body[query_start..];
    if let Some(query_end) = query_rest.iter().position(|&byte| byte == 0) {
        let query = &query_rest[..query_end];
        if !looks_like_sql_text(query) {
            return None;
        }
        if complete {
            // A complete Parse carries the parameter-type count and that many
            // 32-bit OIDs after the query C string. Random binary or a MySQL
            // prefix that happens to align must not pass as a Parse.
            let after = &query_rest[query_end + 1..];
            if after.len() < 2 {
                return None;
            }
            let typed = usize::from(u16::from_be_bytes([after[0], after[1]]));
            if after.len() - 2 != typed.checked_mul(4)? {
                return None;
            }
        }
        let sql = sql_text(query, false);
        return (!sql.is_empty()).then_some(sql);
    }
    if complete || !looks_like_sql_text(query_rest) {
        return None;
    }
    let sql = sql_text(query_rest, cut);
    (!sql.is_empty()).then_some(sql)
}

/// Only display SQL that can be decoded without replacing bytes. TLS ciphertext
/// can accidentally match a database frame header, particularly when capture
/// starts on an established connection. Lossy decoding turns that random data
/// into misleading statements.
fn looks_like_sql_text(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    !text.is_empty()
        && text
            .chars()
            .all(|c| c != '\u{fffd}' && (!c.is_control() || matches!(c, '\t' | '\n' | '\r')))
}

fn sql_text(bytes: &[u8], truncated: bool) -> String {
    let end = bytes
        .iter()
        .position(|&byte| byte == 0)
        .unwrap_or(bytes.len());
    // Callers validate UTF-8 before reaching this function.
    let mut text = std::str::from_utf8(trim_ascii(&bytes[..end]))
        .unwrap_or_default()
        .to_owned();
    if text.is_empty() {
        // A statement that is empty once trimmed is not a statement. Marking
        // it truncated would print a lone ellipsis on the edge.
        return text;
    }
    let clipped = text.chars().count() > MAX_SQL;
    if clipped {
        text = text.chars().take(MAX_SQL).collect();
    }
    if truncated || clipped {
        text.push('…');
    }
    text
}

fn clip(value: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(value).into_owned();
    if text.chars().count() <= max {
        return text;
    }
    let mut cut: String = text.chars().take(max).collect();
    cut.push('…');
    cut
}

fn trim_ascii(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map_or(start, |index| index + 1);
    &bytes[start..end.max(start)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail(payload: &[u8]) -> Detail {
        parse(payload).expect("payload should be recognised")
    }

    #[test]
    fn host_header_is_found_and_trimmed() {
        let request = b"GET /api/orders?page=2 HTTP/1.1\r\nHost:  shop.example.com:8443 \r\nAccept: */*\r\n\r\n";
        assert_eq!(
            detail(request).host.as_deref(),
            Some("shop.example.com:8443")
        );
    }

    #[test]
    fn the_header_name_is_case_insensitive() {
        let request = b"POST /cart HTTP/1.1\r\nhOsT: cart.internal\r\nContent-Length: 0\r\n\r\n";
        assert_eq!(detail(request).host.as_deref(), Some("cart.internal"));
    }

    #[test]
    fn a_response_names_the_protocol_but_never_a_host() {
        let response = b"HTTP/1.1 200 OK\r\nHost: ignored\r\n\r\n";
        let detail = detail(response);
        assert_eq!(detail.protocol, protocol::HTTP);
        assert_eq!(detail.host, None, "a response cannot name a requested host");
    }

    #[test]
    fn a_body_cannot_inject_a_host() {
        let request = b"PUT /upload HTTP/1.1\r\nContent-Type: text/plain\r\n\r\nHost: evil.example";
        assert_eq!(detail(request).host, None);
    }

    /// A header block cut by the sample size must not yield the fragment it
    /// happens to contain. The probe once folded a long write modulo
    /// [`SAMPLE`], so a 286-byte request arrived as its first 30 bytes and the
    /// panel showed `www.sda` for `www.sdasdsad.com`; clamping the copy fixed
    /// the wrap, and this guard covers the case where the value still straddles
    /// the end of what was copied.
    #[test]
    fn a_header_value_cut_by_the_sample_is_not_reported() {
        let request = b"GET / HTTP/1.1\r\nHost: www.sdasdsad";
        assert_eq!(detail(request).host, None, "a cut value is not a host");
    }

    /// The value is complete and only the blank line that ends the block is
    /// missing: a 200-byte request fits in one sample and must still resolve.
    #[test]
    fn a_complete_value_in_an_unterminated_block_is_still_a_host() {
        let request = b"GET / HTTP/1.1\r\nAccept: */*\r\nHost: www.sdasdsad.com\r\n";
        assert_eq!(detail(request).host.as_deref(), Some("www.sdasdsad.com"));
    }

    #[test]
    fn mysql_com_query_carries_the_statement() {
        let sql = "SELECT id, total FROM orders WHERE id = 42";
        let mut packet = vec![0u8; 5];
        let length = (sql.len() + 1) as u32;
        packet[0] = (length & 0xff) as u8;
        packet[1] = ((length >> 8) & 0xff) as u8;
        packet[2] = ((length >> 16) & 0xff) as u8;
        packet[3] = 0;
        packet[4] = 0x03;
        packet.extend_from_slice(sql.as_bytes());
        assert_eq!(detail(&packet).sql.as_deref(), Some(sql));
    }

    #[test]
    fn mysql_prepared_statements_are_read_too() {
        let sql = "INSERT INTO carts (id) VALUES (?)";
        let mut packet = vec![0u8; 5];
        let length = (sql.len() + 1) as u32;
        packet[0] = (length & 0xff) as u8;
        packet[1] = ((length >> 8) & 0xff) as u8;
        packet[2] = ((length >> 16) & 0xff) as u8;
        packet[4] = 0x16;
        packet.extend_from_slice(sql.as_bytes());
        assert_eq!(detail(&packet).sql.as_deref(), Some(sql));
    }

    #[test]
    fn postgres_simple_query_carries_the_statement() {
        let sql = "select * from payments where id = $1";
        let mut message = vec![b'Q'];
        message.extend_from_slice(&((sql.len() + 5) as u32).to_be_bytes());
        message.extend_from_slice(sql.as_bytes());
        message.push(0);
        assert_eq!(detail(&message).sql.as_deref(), Some(sql));
    }

    #[test]
    fn a_message_split_before_its_terminator_is_not_marked_truncated() {
        let sql = "select * from orders";
        let length = 4 + sql.len() + 1;
        let mut message = vec![b'Q'];
        message.extend_from_slice(&(length as u32).to_be_bytes());
        message.extend_from_slice(sql.as_bytes());
        // The NUL terminator arrives in the next write; TCP is allowed to split
        // there, and the statement this sample carries is complete.
        assert_eq!(detail(&message).sql.as_deref(), Some(sql));
    }

    #[test]
    fn postgres_parse_skips_the_statement_name() {
        let sql = "select count(*) from refunds";
        let mut body = Vec::new();
        body.extend_from_slice(b"s1\0");
        body.extend_from_slice(sql.as_bytes());
        body.push(0);
        body.extend_from_slice(&0u16.to_be_bytes());
        let mut message = vec![b'P'];
        message.extend_from_slice(&((body.len() + 4) as u32).to_be_bytes());
        message.extend_from_slice(&body);
        assert_eq!(detail(&message).sql.as_deref(), Some(sql));
    }

    /// The collision the MySQL-first order used to hide: a 22-byte PostgreSQL
    /// Parse has header bytes `P 00 00 00 16`, which little-endian MySQL reads
    /// as a truncated COM_STMT_PREPARE whose body starts at the statement name.
    #[test]
    fn postgres_parse_length_22_is_classified_as_postgres() {
        let mut message = vec![b'P', 0, 0, 0, 22];
        message.extend_from_slice(b"s1\0SELECT ?\0");
        message.extend_from_slice(&1u16.to_be_bytes());
        message.extend_from_slice(&23u32.to_be_bytes());
        assert_eq!(message.len(), 23);
        let parsed = detail(&message);
        assert_eq!(parsed.protocol, protocol::POSTGRES);
        assert_eq!(parsed.sql.as_deref(), Some("SELECT ?"));
    }

    /// A PostgreSQL Query whose declared length ends in 0x16 is also a MySQL
    /// COM_STMT_PREPARE collision; the big-endian framing and C-string
    /// boundary must win.
    #[test]
    fn postgres_query_length_ending_in_16_is_classified_as_postgres() {
        let sql = "SELECT * FROM t_1";
        assert_eq!(sql.len(), 17);
        let length = 4 + sql.len() + 1;
        assert_eq!(
            length & 0xff,
            0x16,
            "low length byte triggers the collision"
        );
        let mut message = vec![b'Q'];
        message.extend_from_slice(&(length as u32).to_be_bytes());
        message.extend_from_slice(sql.as_bytes());
        message.push(0);
        let parsed = detail(&message);
        assert_eq!(parsed.protocol, protocol::POSTGRES);
        assert_eq!(parsed.sql.as_deref(), Some(sql));
    }

    /// The reverse collision: a real MySQL packet whose header starts with
    /// `P` because its 80-byte length fits PostgreSQL's Parse signature must
    /// stay MySQL instead of being stolen by the PostgreSQL branch.
    #[test]
    fn mysql_prepared_with_pg_collision_header_stays_mysql() {
        let sql = format!("INSERT INTO carts (id) VALUES ({})", "?,".repeat(38) + "?");
        let sql = &sql[..80];
        let sql = sql.trim_end_matches(',');
        let mut packet = vec![sql.len() as u8 + 1, 0, 0, 0, 0x16];
        packet.extend_from_slice(sql.as_bytes());
        assert_eq!(packet.len(), 4 + 81);
        let parsed = detail(&packet);
        assert_eq!(parsed.protocol, protocol::MYSQL);
        assert_eq!(parsed.sql.as_deref(), Some(sql));
    }

    /// A real MySQL packet with an 81-byte body starts with `Q` (0x51); the
    /// PostgreSQL parser must not accept its body as a complete Query.
    #[test]
    fn mysql_packet_with_pg_collision_header_stays_mysql() {
        let sql = format!(
            "SELECT id, total FROM orders WHERE id = {}",
            "42 + ".repeat(15) + "0"
        );
        let sql = &sql[..81];
        let sql = sql.trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
        let mut packet = vec![sql.len() as u8 + 1, 0, 0, 0, 0x03];
        packet.extend_from_slice(sql.as_bytes());
        let parsed = detail(&packet);
        assert_eq!(parsed.protocol, protocol::MYSQL);
        assert_eq!(parsed.sql.as_deref(), Some(sql));
    }

    /// A PostgreSQL Parse split by a TCP write is still PostgreSQL, even when
    /// the sample ends mid-query, and never becomes a MySQL statement.
    #[test]
    fn postgres_parse_split_across_writes_stays_postgres() {
        let sql = "SELECT * FROM events WHERE id = 42";
        let mut message = vec![b'P', 0, 0, 0, 0];
        message.extend_from_slice(b"stmt\0");
        message.extend_from_slice(sql.as_bytes());
        message.push(0);
        message.extend_from_slice(&0u16.to_be_bytes());
        let length = (message.len() - 1) as u32;
        message[1..5].copy_from_slice(&length.to_be_bytes());
        let split = 10 + 12;
        let first = detail(&message[..split]);
        assert_eq!(first.protocol, protocol::POSTGRES);
        let first_sql = first.sql.expect("partial query is still SQL");
        assert!(first_sql.ends_with('…'));
        assert!(sql.starts_with(first_sql.trim_end_matches('…')));
        let whole = detail(&message);
        assert_eq!(whole.protocol, protocol::POSTGRES);
        assert_eq!(whole.sql.as_deref(), Some(sql));
    }

    #[test]
    fn a_statement_cut_by_the_sample_is_marked() {
        // Longer than SAMPLE so the slice below is a real sample cut, not the
        // whole statement; SAMPLE moved from 256 to 2048, so this must grow too.
        let sql = "SELECT a, b, c FROM very_wide_table WHERE ".repeat(50);
        let mut packet = vec![0u8; 5];
        let length = (sql.len() + 1) as u32;
        packet[0] = (length & 0xff) as u8;
        packet[1] = ((length >> 8) & 0xff) as u8;
        packet[2] = ((length >> 16) & 0xff) as u8;
        packet[4] = 0x03;
        packet.extend_from_slice(&sql.as_bytes()[..SAMPLE - 8]);
        let text = detail(&packet)
            .sql
            .expect("a truncated statement is still one");
        assert!(text.ends_with('…'));
        assert!(text.chars().count() <= MAX_SQL + 1);
    }

    #[test]
    fn binary_noise_is_ignored() {
        assert!(parse(&[0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc]).is_none());
    }

    #[test]
    fn tls_application_data_is_not_mysql_sql() {
        // A TLS 1.3 application-data record as written by Go's crypto/tls or
        // rustls: type 0x17, version 0x0303, a two-byte length. The first
        // ciphertext byte is 0x03 so the MySQL parser sees COM_QUERY and
        // treats the following bytes as a statement unless the TLS header is
        // rejected before any protocol parser runs.
        let mut record = vec![0x17, 0x03, 0x03, 0x00, 0x16, 0x03];
        record.extend_from_slice(b"SELECT * FROM orders WHERE id = 1");
        assert!(parse(&record).is_none());
    }

    #[test]
    fn binary_bodies_are_never_decoded_as_sql() {
        // A mid-record ciphertext fragment can resemble a complete COM_QUERY.
        let mut packet = vec![10, 0, 0, 0, 0x03];
        packet.extend_from_slice(&[b'S', b'E', b'L', b'E', b'C', b'T', b' ', 0xff, 0xfe, 0x80]);
        assert!(parse(&packet).is_none());
        let mut pg = vec![b'Q', 0, 0, 0, 10];
        pg.extend_from_slice(&[b'Q', b'X', 0xff, 0x80, 0]);
        assert!(parse(&pg).is_none());
    }

    #[test]
    fn utf8_sql_remains_readable() {
        let sql = "SELECT '中文'";
        let mut packet = vec![(sql.len() + 1) as u8, 0, 0, 0, 0x03];
        packet.extend_from_slice(sql.as_bytes());
        assert_eq!(parse(&packet).unwrap().sql.as_deref(), Some(sql));
    }

    #[test]
    fn tls_handshake_is_not_a_mysql_prepared_statement() {
        // A TLS handshake record (0x16 = COM_STMT_PREPARE when read as a
        // MySQL command byte) carries binary extensions, not a statement.
        let mut record = vec![0x16, 0x03, 0x01, 0x00, 0x30, 0x16];
        record.extend_from_slice(b"SELECT * FROM users WHERE token = 'abc'");
        assert!(parse(&record).is_none());
    }

    #[test]
    fn a_plaintext_postgres_query_still_parses() {
        let query = b"Q\0\0\0\x18SELECT 1 WHERE true\0";
        let detail = detail(query);
        assert_eq!(detail.protocol, protocol::POSTGRES);
        assert_eq!(detail.sql.as_deref(), Some("SELECT 1 WHERE true"));
    }

    #[test]
    fn http2_preface_with_binary_frames_is_not_postgres_sql() {
        // A Rust gRPC/HTTP2 client over TLS writes the preface followed by a
        // binary SETTINGS frame. Its first byte is `P`, and the frame contains
        // NULs, which used to turn the bytes after the first NUL into a bogus
        // PostgreSQL statement attached to every TLS flow in the cgroup.
        let mut payload = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".to_vec();
        payload.extend_from_slice(&[0x00, 0x00, 0x12, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]);
        payload.extend_from_slice(&[0x00, 0x03, 0x00, 0x00, 0x00, 0x64, 0x00, 0x04, 0x00]);
        let detail = detail(&payload);
        assert_eq!(detail.protocol, protocol::HTTP2);
        assert_eq!(detail.sql, None);
    }

    #[test]
    fn plaintext_protocol_signatures() {
        for (payload, expected) in [
            (&b"*2\r\n$3\r\nGET\r\n$3\r\nkey\r\n"[..], protocol::REDIS),
            (&b"get example\r\n"[..], protocol::MEMCACHED),
            (&b"set example 0 0 1\r\nx\r\n"[..], protocol::MEMCACHED),
            (&[4, 0, 0, 1, 7, 0, 0, 0, 1, 0][..], protocol::CASSANDRA),
        ] {
            assert_eq!(parse(payload).map(|d| d.protocol), Some(expected));
        }
        assert!(parse(b"*2\r\n$3\r\nGE\r\n").is_none());
        let mut mongo = vec![0; 21];
        mongo[..4].copy_from_slice(&21u32.to_le_bytes());
        mongo[12..16].copy_from_slice(&2013u32.to_le_bytes());
        assert_eq!(parse(&mongo).map(|d| d.protocol), Some(protocol::MONGODB));
    }

    #[test]
    fn binary_protocol_headers() {
        let clickhouse = b"\0\x11ClickHouse client\x01\x02";
        assert_eq!(
            parse(clickhouse).map(|d| d.protocol),
            Some(protocol::CLICKHOUSE)
        );
        let kafka = b"\0\0\0\x0d\0\x03\0\x01\0\0\0\x01\0\x03abc";
        assert_eq!(parse(kafka).map(|d| d.protocol), Some(protocol::KAFKA));
        let zk = b"\0\0\0\x08\xff\xff\xff\xff\0\0\0\x0b";
        assert!(parse(zk).is_none()); // Too short for the generic header reader.
        let zk = b"\0\0\0\x0c\xff\xff\xff\xff\0\0\0\x0b\0\0\0\0";
        assert_eq!(parse(zk).map(|d| d.protocol), Some(protocol::ZOOKEEPER));
        let dns = b"\0\x15\x12\x34\x01\0\0\x01\0\0\0\0\0\0\x03abc\0\0\x01\0\x01";
        assert_eq!(parse(dns).map(|d| d.protocol), Some(protocol::DNS));
    }

    #[test]
    fn a_large_pg_length_without_a_valid_parse_body_is_ignored() {
        // Even a short non-HTTP payload that happens to start with P should not
        // yield SQL when its declared length is outside the protocol limit or
        // the Parse body has no terminator.
        let mut fake = vec![b'P', 0x7f, 0xff, 0xff, 0xff];
        fake.extend_from_slice(b"garbage\0more bytes");
        assert!(parse(&fake).is_none());
    }

    #[test]
    fn a_record_decodes_its_header() {
        let mut raw = vec![0u8; HEADER + SAMPLE];
        raw[48..52].copy_from_slice(&(9u32).to_ne_bytes());
        raw[52..56].copy_from_slice(&HAS_FLOW.to_ne_bytes());
        raw[40..48].copy_from_slice(&7u64.to_ne_bytes());
        raw[HEADER..HEADER + 9].copy_from_slice(b"GET / HTT");
        let sample = decode(&raw).expect("a well-formed record");
        assert_eq!(sample.cgroup, 7);
        assert_eq!(sample.payload, b"GET / HTT");
        assert!(sample.flow.is_some());
    }

    /// The C struct and this decoder have to agree on one layout; the object
    /// is compiled separately, so a source contract is the only place the two
    /// can be compared.
    #[test]
    fn the_probe_and_the_parser_agree_on_the_sample_layout() {
        let source = include_str!("../bpf/net.bpf.c");
        assert!(source.contains(&format!("#define L7_SAMPLE {SAMPLE}")));
        assert!(source.contains(&format!("#define L7_HAS_FLOW {HAS_FLOW}U")));
        assert!(source.contains("bpf_perf_event_output"));
    }
}
