//! NSS / NSPR adapter.
//!
//! NSS performs TLS I/O through NSPR's file-descriptor abstraction:
//!
//! | symbol     | direction | return                                      |
//! |------------|-----------|---------------------------------------------|
//! | `PR_Write` | outbound  | `> 0`: bytes written, `<= 0` error          |
//! | `PR_Read`  | inbound   | `> 0`: bytes read, `0` EOF, `< 0` error     |
//!
//! `PR_Write` / `PR_Read` operate on an opaque `PRFileDesc *`, not on an
//! operating-system descriptor, and NSPR exposes no setter probe that yields
//! the socket number in the same shape as `SSL_set_fd`. Captured records
//! therefore carry `fd == -1`: plaintext is reported per runtime but is not
//! merged into a TCP flow.
//!
//! Note: the profile mirrors NSPR's documented public ABI; it has not been
//! run against an NSS binary in the validation environment.

use super::{current_arch, point};
use crate::tls::events::Runtime;
use crate::tls::profiles::ProbeProfile;

pub fn profiles() -> Vec<ProbeProfile> {
    vec![ProbeProfile {
        id: "nss-nspr-public-io-v1".to_string(),
        runtime: Runtime::Nss,
        program_prefix: "nss",
        arch: current_arch(),
        points: vec![
            point("PR_Write", false, false),
            point("PR_Read", true, false),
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
        assert_eq!(profile.runtime, Runtime::Nss);
        let names: Vec<String> = profile
            .points
            .iter()
            .flat_map(|point| [point.entry_program(&profile), point.exit_program(&profile)])
            .collect();
        for expected in [
            "tls_nss_write_enter",
            "tls_nss_write_exit",
            "tls_nss_read_enter",
            "tls_nss_read_exit",
        ] {
            assert!(
                names.iter().any(|name| name == expected),
                "missing {expected}"
            );
        }
    }
}
