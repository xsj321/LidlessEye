//! Version-aware probe profiles.
//!
//! A profile is the contract between discovery and attachment: it names the
//! TLS runtime, the symbols a binary must export, and how the ABI at those
//! symbols is read. Attachment only happens after a binary matches a profile
//! exactly — same symbol set, supported architecture, a recognised library
//! identity. Fuzzy symbol matching is not a profile.

use crate::tls::events::Runtime;

/// How one argument of a probed function is read at the probe boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Argument {
    /// `SSL *` (or equivalent handle): first argument, a pointer.
    Handle,
    /// The caller's plaintext buffer: second argument, a user pointer.
    Buffer,
    /// Requested byte count: third argument, integer.
    Length,
    /// `size_t *` out-parameter receiving the actual count (`*_ex` APIs).
    OutLength,
}

/// How the function's return value determines the actual byte count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReturnDecode {
    /// The return value is the count; `<= 0` is an error or retry.
    DirectCount,
    /// The return value is 1 on success and the count is read from the
    /// out-parameter; 0 is an error or retry.
    OutParameterCount,
}

/// One function a probe attaches to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbePoint {
    pub symbol: String,
    /// Whether this is a read from the application's point of view.
    pub inbound: bool,
    /// Whether this uses the `_ex` ABI with an out-parameter.
    pub out_parameter: bool,
}

impl ProbePoint {
    /// Name of the uprobe program that records the call arguments.
    pub fn entry_program(&self, profile: &ProbeProfile) -> String {
        format!(
            "tls_{}_{}_enter",
            profile.program_prefix,
            program_suffix(self)
        )
    }

    /// Name of the uretprobe program that reads the return value and emits.
    pub fn exit_program(&self, profile: &ProbeProfile) -> String {
        format!(
            "tls_{}_{}_exit",
            profile.program_prefix,
            program_suffix(self)
        )
    }
}

fn program_suffix(point: &ProbePoint) -> String {
    let direction = if point.inbound { "read" } else { "write" };
    if point.out_parameter {
        format!("{direction}_ex")
    } else {
        direction.to_string()
    }
}

/// A validated compatibility profile for one TLS runtime and ABI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeProfile {
    pub id: String,
    pub runtime: Runtime,
    /// Prefix of the BPF program names for this adapter, e.g. `openssl`.
    pub program_prefix: &'static str,
    /// Architecture the profile was validated for, e.g. `x86_64`, `aarch64`.
    pub arch: String,
    /// Symbols that must all resolve in the target binary.
    pub points: Vec<ProbePoint>,
    /// Symbols the adapter also uses for correlation, if any.
    pub auxiliary_symbols: Vec<String>,
    /// Build IDs this profile was explicitly validated against, if pinned.
    pub known_build_ids: Vec<String>,
}

impl ProbeProfile {
    pub fn required_symbols(&self) -> Vec<&str> {
        let mut symbols: Vec<&str> = self.points.iter().map(|p| p.symbol.as_str()).collect();
        symbols.extend(self.auxiliary_symbols.iter().map(String::as_str));
        symbols
    }

    pub fn supports_arch(&self, arch: &str) -> bool {
        self.arch == arch
    }
}

/// Profiles known to this build. Only runtimes with a profile here can ever
/// be attached; the others are detected and reported as unsupported.
pub fn profiles() -> Vec<ProbeProfile> {
    let mut all = Vec::new();
    all.extend(crate::tls::adapters::openssl::profiles());
    all
}

/// Profiles for one runtime.
pub fn for_runtime(runtime: Runtime) -> Vec<ProbeProfile> {
    profiles()
        .into_iter()
        .filter(|profile| profile.runtime == runtime)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openssl_profiles_cover_both_apis_and_both_directions() {
        let profiles = for_runtime(Runtime::OpenSsl);
        assert!(!profiles.is_empty());
        let symbols: Vec<&str> = profiles
            .iter()
            .flat_map(|p| p.points.iter().map(|point| point.symbol.as_str()))
            .collect();
        for expected in ["SSL_write", "SSL_write_ex", "SSL_read", "SSL_read_ex"] {
            assert!(symbols.contains(&expected), "missing {expected}");
        }
    }

    #[test]
    fn a_profile_only_matches_its_own_architecture() {
        let profile = profiles().remove(0);
        assert!(profile.supports_arch(&profile.arch));
        assert!(!profile.supports_arch("not-an-arch"));
    }

    #[test]
    fn unvalidated_runtimes_have_no_profiles() {
        for runtime in [
            Runtime::BoringSsl,
            Runtime::LibreSsl,
            Runtime::GoTls,
            Runtime::Rustls,
            Runtime::GnuTls,
            Runtime::Nss,
            Runtime::WolfSsl,
            Runtime::MbedTls,
            Runtime::AwsLc,
        ] {
            assert!(
                for_runtime(runtime).is_empty(),
                "{runtime:?} must not be attachable without a validated profile"
            );
        }
    }
}
