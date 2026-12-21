//! OpenSSL adapter.
//!
//! OpenSSL (and OpenSSL-compatible ABIs such as BoringSSL and AWS-LC, which
//! are *not* attached under this profile — they have their own adapters) is
//! the first validated runtime. The ABI contract is the libssl public API:
//!
//! | symbol         | direction | return                               |
//! |----------------|-----------|--------------------------------------|
//! | `SSL_write`    | outbound  | `> 0`: bytes written, `<= 0` error   |
//! | `SSL_write_ex` | outbound  | `1`: bytes written to `*written`     |
//! | `SSL_read`     | inbound   | `> 0`: bytes read, `<= 0` error      |
//! | `SSL_read_ex`  | inbound   | `1`: bytes read to `*readbytes`      |
//!
//! `SSL_set_fd` and `SSL_free` are auxiliary symbols used for socket
//! correlation: the first records the application file descriptor per
//! `SSL *`, the second drops it so a recycled address cannot inherit a stale
//! socket. Applications that attach the transport through `SSL_set_bio`
//! instead of `SSL_set_fd` are still captured, with `fd == -1`, and user space
//! reports their socket correlation as unavailable rather than guessing.
//!
//! The kernel programs are named `tls_openssl_write_enter`, `tls_openssl_write_exit`
//! and so on (see [`ProbePoint::entry_program`] / [`ProbePoint::exit_program`]).

use super::{auxiliary, current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

/// All OpenSSL profiles known to this build.
///
/// There is one profile per validated ABI. OpenSSL 1.1 and 3.x share the same
/// four I/O entry points and return conventions, so one profile covers both;
/// the build id list stays empty because the profile is not pinned to a single
/// distribution build.
pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "openssl-public-io-v1".to_string(),
        runtime: Runtime::OpenSsl,
        program_prefix: "openssl",
        arch: current_arch(),
        points: vec![
            point("SSL_write", false, false),
            point("SSL_write_ex", false, true),
            point("SSL_read", true, false),
            point("SSL_read_ex", true, true),
        ],
        auxiliary: vec![
            auxiliary(SET_FD_SYMBOL, "tls_openssl_set_fd"),
            auxiliary(FREE_SYMBOL, "tls_openssl_free"),
        ],
        known_build_ids: Vec::new(),
    }]
}

/// The `SSL_set_fd` auxiliary symbol for this adapter.
pub const SET_FD_SYMBOL: &str = "SSL_set_fd";
/// The `SSL_free` auxiliary symbol for this adapter.
pub const FREE_SYMBOL: &str = "SSL_free";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_profile_uses_the_program_names_the_bpf_object_defines() {
        let profile = profiles().remove(0);
        let names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        for expected in [
            "tls_openssl_write_enter",
            "tls_openssl_write_exit",
            "tls_openssl_write_ex_enter",
            "tls_openssl_write_ex_exit",
            "tls_openssl_read_enter",
            "tls_openssl_read_exit",
            "tls_openssl_read_ex_enter",
            "tls_openssl_read_ex_exit",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }

    #[test]
    fn the_auxiliary_symbols_are_required_for_correlation() {
        let profile = profiles().remove(0);
        let required = profile.required_symbols();
        assert!(required.contains(&SET_FD_SYMBOL));
        assert!(required.contains(&FREE_SYMBOL));
        let programs: Vec<&str> = profile
            .auxiliary
            .iter()
            .map(|probe| probe.program.as_str())
            .collect();
        assert_eq!(programs, ["tls_openssl_set_fd", "tls_openssl_free"]);
    }
}
