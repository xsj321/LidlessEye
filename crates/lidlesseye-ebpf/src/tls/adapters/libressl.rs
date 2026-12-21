//! LibreSSL adapter.
//!
//! LibreSSL keeps the classic OpenSSL API for plaintext transport:
//!
//! | symbol      | direction | return                             |
//! |-------------|-----------|------------------------------------|
//! | `SSL_write` | outbound  | `> 0`: bytes written, `<= 0` error |
//! | `SSL_read`  | inbound   | `> 0`: bytes read, `<= 0` error    |
//!
//! `SSL_set_fd` / `SSL_free` are required auxiliary symbols used to correlate
//! the `SSL *` handle with the application socket. Discovery recognises
//! LibreSSL by `libtls.so*` names or `LIBRESSL_version_number`.
//!
//! Note: the profile mirrors LibreSSL's documented public ABI; it has not
//! been run against a LibreSSL binary in the validation environment.

use super::{auxiliary, current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "libressl-public-io-v1".to_string(),
        runtime: Runtime::LibreSsl,
        program_prefix: "libressl",
        arch: current_arch(),
        points: vec![
            point("SSL_write", false, false),
            point("SSL_read", true, false),
        ],
        auxiliary: vec![
            auxiliary("SSL_set_fd", "tls_libressl_set_fd"),
            auxiliary("SSL_free", "tls_libressl_free"),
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
        assert_eq!(profile.runtime, Runtime::LibreSsl);
        let mut names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        names.extend(profile.auxiliary.iter().map(|probe| probe.program.clone()));
        for expected in [
            "tls_libressl_write_enter",
            "tls_libressl_write_exit",
            "tls_libressl_read_enter",
            "tls_libressl_read_exit",
            "tls_libressl_set_fd",
            "tls_libressl_free",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }
}
