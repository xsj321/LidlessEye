//! GnuTLS adapter.
//!
//! GnuTLS exposes one record-level send and receive call:
//!
//! | symbol                  | direction | return                             |
//! |-------------------------|-----------|------------------------------------|
//! | `gnutls_record_send`    | outbound  | `> 0`: bytes sent, `< 0` error      |
//! | `gnutls_record_recv`    | inbound   | `> 0`: bytes read, `<= 0` EOF/error |
//!
//! Both take `(gnutls_session_t, void *, size_t)` and return `ssize_t`, the
//! same register shape as the classic OpenSSL calls. When the application
//! attached its socket with `gnutls_transport_set_int`, the optional
//! auxiliary probe records the descriptor so the session can be correlated to
//! its TCP flow; applications using custom pull/push callbacks keep `fd == -1`
//! and are reported as uncorrelated.
//!
//! Note: the profile mirrors GnuTLS's documented public ABI; it has not been
//! run against a GnuTLS binary in the validation environment.

use super::{auxiliary, current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::{AuxiliaryProbe, ProbeProfile};

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "gnutls-public-io-v1".to_string(),
        runtime: Runtime::GnuTls,
        program_prefix: "gnutls",
        arch: current_arch(),
        points: vec![
            point("gnutls_record_send", false, false),
            point("gnutls_record_recv", true, false),
        ],
        auxiliary: vec![
            AuxiliaryProbe {
                required: false,
                ..auxiliary("gnutls_transport_set_int", "tls_gnutls_set_fd")
            },
            AuxiliaryProbe {
                required: false,
                ..auxiliary("gnutls_deinit", "tls_gnutls_free")
            },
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
        assert_eq!(profile.runtime, Runtime::GnuTls);
        let mut names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        names.extend(profile.auxiliary.iter().map(|probe| probe.program.clone()));
        for expected in [
            "tls_gnutls_write_enter",
            "tls_gnutls_write_exit",
            "tls_gnutls_read_enter",
            "tls_gnutls_read_exit",
            "tls_gnutls_set_fd",
            "tls_gnutls_free",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
        assert!(
            !profile
                .required_symbols()
                .contains(&"gnutls_transport_set_int")
        );
    }
}
