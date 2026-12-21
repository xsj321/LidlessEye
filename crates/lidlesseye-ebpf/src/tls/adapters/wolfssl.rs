//! wolfSSL adapter.
//!
//! wolfSSL exposes the classic C I/O pair:
//!
//! | symbol          | direction | return                              |
//! |-----------------|-----------|-------------------------------------|
//! | `wolfSSL_write` | outbound  | `> 0`: bytes written, `<= 0` error   |
//! | `wolfSSL_read`  | inbound   | `> 0`: bytes read, `0` closed, `< 0` |
//!
//! `wolfSSL_set_fd` / `wolfSSL_free` are required auxiliary symbols used to
//! correlate the `WOLFSSL *` handle with the application socket.
//!
//! Note: the profile mirrors wolfSSL's documented public ABI; it has not been
//! run against a wolfSSL binary in the validation environment.

use super::{auxiliary, current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "wolfssl-public-io-v1".to_string(),
        runtime: Runtime::WolfSsl,
        program_prefix: "wolfssl",
        arch: current_arch(),
        points: vec![
            point("wolfSSL_write", false, false),
            point("wolfSSL_read", true, false),
        ],
        auxiliary: vec![
            auxiliary("wolfSSL_set_fd", "tls_wolfssl_set_fd"),
            auxiliary("wolfSSL_free", "tls_wolfssl_free"),
        ],
        known_build_ids: Vec::new(),
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_profile_names_every_io_and_auxiliary_program() {
        let profile = profiles().remove(0);
        assert_eq!(profile.runtime, Runtime::WolfSsl);
        let mut names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        names.extend(profile.auxiliary.iter().map(|probe| probe.program.clone()));
        for expected in [
            "tls_wolfssl_write_enter",
            "tls_wolfssl_write_exit",
            "tls_wolfssl_read_enter",
            "tls_wolfssl_read_exit",
            "tls_wolfssl_set_fd",
            "tls_wolfssl_free",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }
}
