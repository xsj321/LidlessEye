//! Socket and TLS object correlation helpers.
//!
//! The TLS event carries the `SSL *` address (`tls_object`), the application
//! file descriptor learned from `SSL_set_fd`, the cgroup and — where the
//! adapter can read it — a socket cookie. To attach a plaintext sample to the
//! connection map we need the TCP five-tuple of that file descriptor.
//!
//! User space resolves it through `/proc`: `/proc/<pid>/fd/<fd>` names the
//! socket inode, and `/proc/<pid>/net/tcp` (or `tcp6`) lists the inode with
//! its local and remote endpoints. Nothing is guessed: a descriptor that is
//! not a socket, a socket that is not in the TCP tables, or an adapter that
//! could not learn the descriptor (`fd == -1`) all produce `None`, and the
//! caller reports correlation as unavailable.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use crate::tls::events::TlsEvent;

/// Address family numbers as they appear in the flow key and `/proc/net`.
pub const AF_INET: u16 = 2;
pub const AF_INET6: u16 = 10;

/// One TCP connection as seen in `/proc/<pid>/net/tcp{,6}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SocketIdentity {
    pub inode: u64,
    pub local: SocketAddr,
    pub remote: SocketAddr,
    pub family: u16,
}

impl SocketIdentity {
    /// The 40-byte flow key layout the connection map uses:
    /// `saddr[16] | daddr[16] | sport | dport | family | pad`, all native
    /// endian for the integer fields.
    pub fn flow_key(&self) -> [u8; 40] {
        let mut key = [0u8; 40];
        write_address(&mut key[0..16], self.local.ip());
        write_address(&mut key[16..32], self.remote.ip());
        key[32..34].copy_from_slice(&self.local.port().to_ne_bytes());
        key[34..36].copy_from_slice(&self.remote.port().to_ne_bytes());
        key[36..38].copy_from_slice(&self.family.to_ne_bytes());
        key
    }
}

fn write_address(dst: &mut [u8], ip: IpAddr) {
    match ip {
        IpAddr::V4(v4) => dst[..4].copy_from_slice(&v4.octets()),
        IpAddr::V6(v6) => dst.copy_from_slice(&v6.octets()),
    }
}

/// Parse the inode from the target of a `/proc/<pid>/fd/<fd>` symlink, for
/// example `socket:[123456]`. Returns `None` for pipes, files and anon inodes.
pub fn socket_inode_from_link(link: &str) -> Option<u64> {
    let rest = link.strip_prefix("socket:[")?.strip_suffix(']')?;
    rest.parse().ok()
}

/// Read the socket inode of `fd` in process `pid`.
pub fn socket_inode(pid: u32, fd: i32) -> Option<u64> {
    if fd < 0 {
        return None;
    }
    let link = std::fs::read_link(format!("/proc/{pid}/fd/{fd}")).ok()?;
    socket_inode_from_link(link.to_str()?)
}

/// Parse the hex IPv4 address `/proc/net/tcp` prints (`0100007F` for
/// `127.0.0.1`). The field is the 32-bit address printed as host-order hex:
/// on a little-endian host the bytes come out reversed relative to the
/// network-order address, so the value is byte-swapped before taking the
/// octets.
fn parse_ipv4_hex(hex: &str) -> Option<Ipv4Addr> {
    if hex.len() != 8 {
        return None;
    }
    let value = u32::from_str_radix(hex, 16).ok()?;
    Some(Ipv4Addr::from(value.swap_bytes().to_be_bytes()))
}

/// Parse the hex IPv6 address `/proc/net/tcp6` prints: 32 hex characters as
/// four 32-bit words, each printed in host order.
fn parse_ipv6_hex(hex: &str) -> Option<Ipv6Addr> {
    if hex.len() != 32 {
        return None;
    }
    let mut bytes = [0u8; 16];
    for (index, chunk) in hex.as_bytes().chunks(8).enumerate() {
        let word = u32::from_str_radix(std::str::from_utf8(chunk).ok()?, 16).ok()?;
        bytes[index * 4..index * 4 + 4].copy_from_slice(&word.swap_bytes().to_be_bytes());
    }
    Some(Ipv6Addr::from(bytes))
}

fn parse_endpoint(field: &str, family: u16) -> Option<SocketAddr> {
    let (address, port) = field.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let ip = match family {
        AF_INET => IpAddr::V4(parse_ipv4_hex(address)?),
        AF_INET6 => {
            let ip = parse_ipv6_hex(address)?;
            // A dual-stack socket reports an IPv4 peer as `::ffff:a.b.c.d`.
            // The connection map stores IPv4 by its v4 form, so the key must
            // do the same or the lookup would miss.
            match ip.to_ipv4_mapped() {
                Some(v4) => IpAddr::V4(v4),
                None => IpAddr::V6(ip),
            }
        }
        _ => return None,
    };
    Some(SocketAddr::new(ip, port))
}

/// Parse the contents of `/proc/<pid>/net/tcp` (`family = AF_INET`) or
/// `/proc/<pid>/net/tcp6` (`family = AF_INET6`).
///
/// The header line is skipped; malformed lines are skipped rather than
/// aborting the table.
pub fn parse_proc_net_tcp(text: &str, family: u16) -> Vec<SocketIdentity> {
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 {
            continue;
        }
        let Some(local) = parse_endpoint(fields[1], family) else {
            continue;
        };
        let Some(remote) = parse_endpoint(fields[2], family) else {
            continue;
        };
        let Ok(inode) = fields[9].parse::<u64>() else {
            continue;
        };
        out.push(SocketIdentity {
            inode,
            local,
            remote,
            family,
        });
    }
    out
}

/// Resolve the TCP connection of `fd` in process `pid`.
///
/// Tries IPv4 and IPv6 tables. Returns `None` when the descriptor is not a
/// socket, when the process has gone away, or when the inode is not in either
/// table (for example a UDP socket or a socket from another network namespace
/// that `/proc/<pid>/net` does not expose).
pub fn resolve(pid: u32, fd: i32) -> Option<SocketIdentity> {
    let inode = socket_inode(pid, fd)?;
    for (path, family) in [
        (format!("/proc/{pid}/net/tcp"), AF_INET),
        (format!("/proc/{pid}/net/tcp6"), AF_INET6),
    ] {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        if let Some(identity) = parse_proc_net_tcp(&text, family)
            .into_iter()
            .find(|entry| entry.inode == inode)
        {
            return Some(identity);
        }
    }
    None
}

/// Native rustls has no socket descriptor. Correlate only when the process
/// owns exactly one connected TCP socket. Multiple candidates remain
/// uncorrelated, including when descriptors are shared or duplicated.
pub fn unique_tcp_flow(pid: u32) -> Option<SocketIdentity> {
    use std::collections::HashSet;
    let mut inodes = HashSet::new();
    for entry in std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.flatten() {
        let link = std::fs::read_link(entry.path()).ok();
        if let Some(inode) = link
            .as_deref()
            .and_then(|p| p.to_str())
            .and_then(socket_inode_from_link)
        {
            inodes.insert(inode);
        }
    }
    let mut found = None;
    for (path, family) in [
        (format!("/proc/{pid}/net/tcp"), AF_INET),
        (format!("/proc/{pid}/net/tcp6"), AF_INET6),
    ] {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        for identity in parse_proc_net_tcp(&text, family) {
            if inodes.contains(&identity.inode) && identity.remote.port() != 0 {
                if found.is_some() {
                    return None;
                }
                found = Some(identity);
            }
        }
    }
    found
}

/// The flow key of a TLS event, when its file descriptor can be resolved to a
/// TCP connection.
///
/// An adapter that could not learn the descriptor emits `fd == -1` and this
/// returns `None`: the event is still reported as TLS plaintext, but it
/// cannot be joined to the connection map.
pub fn flow_key(event: &TlsEvent) -> Option<[u8; 40]> {
    resolve(event.pid, event.fd).map(|identity| identity.flow_key())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TCP4: &str = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0
   1: 0200000A:A000 0700000A:1F90 01 00000000:00000000 00:00000000 00000000     0        0 67890 1 0000000000000000 20 4 30 10 -1
";

    #[test]
    fn tcp4_lines_parse_with_addresses_and_inodes() {
        let entries = parse_proc_net_tcp(TCP4, AF_INET);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].inode, 12345);
        assert_eq!(entries[0].local, "127.0.0.1:8080".parse().unwrap());
        assert_eq!(entries[1].inode, 67890);
        assert_eq!(entries[1].local, "10.0.0.2:40960".parse().unwrap());
        assert_eq!(entries[1].remote, "10.0.0.7:8080".parse().unwrap());
    }

    #[test]
    fn the_flow_key_layout_matches_the_connection_map() {
        let entries = parse_proc_net_tcp(TCP4, AF_INET);
        let key = entries[1].flow_key();
        assert_eq!(&key[0..4], &[10, 0, 0, 2]);
        assert_eq!(&key[16..20], &[10, 0, 0, 7]);
        assert_eq!(u16::from_ne_bytes([key[32], key[33]]), 40960);
        assert_eq!(u16::from_ne_bytes([key[34], key[35]]), 8080);
        assert_eq!(u16::from_ne_bytes([key[36], key[37]]), AF_INET);
        // The remaining address bytes are zero for IPv4.
        assert!(key[4..16].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn a_mapped_ipv6_peer_is_stored_as_ipv4() {
        // ::ffff:10.0.0.7, printed as four host-order words.
        let text = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00000200000A:A000 0000000000000000FFFF00000700000A:1F90 01 00000000:00000000 00:00000000 00000000 0 0 4242 1 0 20 4 30 10 -1
";
        let entries = parse_proc_net_tcp(text, AF_INET6);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].local, "10.0.0.2:40960".parse().unwrap());
        assert_eq!(entries[0].remote, "10.0.0.7:8080".parse().unwrap());
        let key = entries[0].flow_key();
        assert_eq!(&key[0..4], &[10, 0, 0, 2]);
        assert_eq!(&key[16..20], &[10, 0, 0, 7]);
    }

    #[test]
    fn only_socket_links_carry_an_inode() {
        assert_eq!(socket_inode_from_link("socket:[12345]"), Some(12345));
        assert_eq!(socket_inode_from_link("pipe:[12345]"), None);
        assert_eq!(socket_inode_from_link("/tmp/file"), None);
        assert_eq!(socket_inode_from_link("socket:[abc]"), None);
    }
}
