//! mbedTLS adapter.
//!
//! mbedTLS exposes one C call per direction:
//!
//! | symbol              | direction | return                            |
//! |---------------------|-----------|-----------------------------------|
//! | `mbedtls_ssl_write` | outbound  | `> 0`: bytes written, `<= 0` error |
//! | `mbedtls_ssl_read`  | inbound   | `> 0`: bytes read, `0` closed, `< 0` |
//!
//! mbedTLS takes its transport through `mbedtls_ssl_set_bio` callbacks with
//! an opaque `p_bio` value, not a descriptor setter, so no descriptor is
//! learned: captured records carry `fd == -1` and are reported per runtime
//! without a TCP flow.
//!
//! Note: the profile mirrors mbedTLS's documented public ABI; it has not been
//! run against an mbedTLS binary in the validation environment.

use super::{current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "mbedtls-public-io-v1".to_string(),
        runtime: Runtime::MbedTls,
        program_prefix: "mbedtls",
        arch: current_arch(),
        points: vec![
            point("mbedtls_ssl_write", false, false),
            point("mbedtls_ssl_read", true, false),
        ],
        auxiliary: Vec::new(),
        known_build_ids: Vec::new(),
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_profile_names_every_io_program() {
        let profile = profiles().remove(0);
        assert_eq!(profile.runtime, Runtime::MbedTls);
        let names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        for expected in [
            "tls_mbedtls_write_enter",
            "tls_mbedtls_write_exit",
            "tls_mbedtls_read_enter",
            "tls_mbedtls_read_exit",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }
}
