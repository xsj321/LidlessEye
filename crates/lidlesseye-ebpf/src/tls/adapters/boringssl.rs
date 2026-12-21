//! BoringSSL adapter.
//!
//! BoringSSL exports the OpenSSL 1.1 public I/O API with the same argument
//! shape and return conventions:
//!
//! | symbol         | direction | return                               |
//! |----------------|-----------|--------------------------------------|
//! | `SSL_write`    | outbound  | `> 0`: bytes written, `<= 0` error   |
//! | `SSL_write_ex` | outbound  | `1`: bytes written to `*written`     |
//! | `SSL_read`     | inbound   | `> 0`: bytes read, `<= 0` error      |
//! | `SSL_read_ex`  | inbound   | `1`: bytes read to `*readbytes`      |
//!
//! `SSL_set_fd` / `SSL_free` are required auxiliary symbols used to correlate
//! the `SSL *` handle with the application socket. BoringSSL's symbols are
//! recognised by the `BORSSL_*` namespace during discovery.
//!
//! Note: the profile mirrors BoringSSL's documented public ABI; it has not
//! been run against a BoringSSL binary in the validation environment.

use super::{auxiliary, current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "boringssl-public-io-v1".to_string(),
        runtime: Runtime::BoringSsl,
        program_prefix: "boring",
        arch: current_arch(),
        points: vec![
            point("SSL_write", false, false),
            point("SSL_write_ex", false, true),
            point("SSL_read", true, false),
            point("SSL_read_ex", true, true),
        ],
        auxiliary: vec![
            auxiliary("SSL_set_fd", "tls_boring_set_fd"),
            auxiliary("SSL_free", "tls_boring_free"),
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
        assert_eq!(profile.runtime, Runtime::BoringSsl);
        let mut names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        names.extend(profile.auxiliary.iter().map(|probe| probe.program.clone()));
        for expected in [
            "tls_boring_write_enter",
            "tls_boring_write_exit",
            "tls_boring_write_ex_enter",
            "tls_boring_write_ex_exit",
            "tls_boring_read_enter",
            "tls_boring_read_exit",
            "tls_boring_read_ex_enter",
            "tls_boring_read_ex_exit",
            "tls_boring_set_fd",
            "tls_boring_free",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }
}
