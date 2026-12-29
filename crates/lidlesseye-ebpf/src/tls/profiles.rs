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

/// One auxiliary probe attached for correlation rather than for payload
/// capture (for example `SSL_set_fd` / `SSL_free` recording the socket of an
/// object). Auxiliary probes run on entry only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuxiliaryProbe {
    /// The exported symbol the uprobe attaches to.
    pub symbol: String,
    /// Name of the BPF program in `tls.bpf.o` that handles the probe.
    pub program: String,
    /// Whether the image must export `symbol` for the profile to match.
    /// Optional auxiliary probes are attached only when the image has them.
    pub required: bool,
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
    /// Probes the adapter uses for correlation, if any.
    pub auxiliary: Vec<AuxiliaryProbe>,
    /// Build IDs this profile was explicitly validated against, if pinned.
    pub known_build_ids: Vec<String>,
}

impl ProbeProfile {
    pub fn required_symbols(&self) -> Vec<&str> {
        let mut symbols: Vec<&str> = self.points.iter().map(|p| p.symbol.as_str()).collect();
        symbols.extend(
            self.auxiliary
                .iter()
                .filter(|probe| probe.required)
                .map(|probe| probe.symbol.as_str()),
        );
        symbols
    }

    pub fn supports_arch(&self, arch: &str) -> bool {
        self.arch == arch
    }

    /// Number of BPF links a fully attached profile owns: two links (entry
    /// and return) per probe point, one link per auxiliary probe.
    pub fn probe_count(&self) -> usize {
        let links_per_point = if matches!(self.runtime, Runtime::Rustls | Runtime::GoTls) {
            1
        } else {
            2
        };
        self.points.len() * links_per_point + self.auxiliary.len()
    }
}

/// Profiles known to this build. Only runtimes with a profile here can ever
/// be attached; the others are detected and reported as unsupported.
pub fn profiles() -> Vec<ProbeProfile> {
    let mut all = Vec::new();
    all.extend(crate::tls::adapters::openssl::profiles());
    all.extend(crate::tls::adapters::boringssl::profiles());
    all.extend(crate::tls::adapters::libressl::profiles());
    all.extend(crate::tls::adapters::awslc::profiles());
    all.extend(crate::tls::adapters::gnutls::profiles());
    all.extend(crate::tls::adapters::nss::profiles());
    all.extend(crate::tls::adapters::wolfssl::profiles());
    all.extend(crate::tls::adapters::mbedtls::profiles());
    // The Rustls symbol is resolved from each executable's Rust mangling
    // during discovery. Its entry probe samples the input slice.
    all.push(ProbeProfile {
        id: "rustls-writer-entry-v1".into(),
        runtime: Runtime::Rustls,
        program_prefix: "rustls",
        arch: "x86_64".into(),
        points: vec![ProbePoint {
            symbol: "rustls-writer-symbol".into(),
            inbound: false,
            out_parameter: false,
        }],
        auxiliary: vec![],
        known_build_ids: vec![],
    });
    all.push(ProbeProfile {
        id: "gotls-write-entry-amd64-v1".into(),
        runtime: Runtime::GoTls,
        program_prefix: "gotls",
        arch: "x86_64".into(),
        points: vec![ProbePoint {
            symbol: "crypto/tls.(*Conn).Write".into(),
            inbound: false,
            out_parameter: false,
        }],
        auxiliary: vec![],
        known_build_ids: vec![],
    });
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
    fn every_c_abi_runtime_has_a_profile() {
        for runtime in [
            Runtime::OpenSsl,
            Runtime::BoringSsl,
            Runtime::LibreSsl,
            Runtime::AwsLc,
            Runtime::GnuTls,
            Runtime::Nss,
            Runtime::WolfSsl,
            Runtime::MbedTls,
            Runtime::Rustls,
        ] {
            assert!(
                !for_runtime(runtime).is_empty(),
                "{runtime:?} should have an adapter profile"
            );
        }
    }

    #[test]
    fn runtimes_without_a_probe_engine_stay_unattached() {
        for runtime in [Runtime::Other(99)] {
            assert!(
                for_runtime(runtime).is_empty(),
                "{runtime:?} must not be attachable without a validated profile"
            );
        }
    }

    #[test]
    fn profiles_do_not_share_program_names() {
        let mut seen = std::collections::HashSet::new();
        for profile in profiles() {
            for point in &profile.points {
                let mut names = vec![point.entry_program(&profile)];
                if !matches!(profile.runtime, Runtime::Rustls | Runtime::GoTls) {
                    names.push(point.exit_program(&profile));
                }
                for name in names {
                    assert!(seen.insert(name.clone()), "duplicate program name {name}");
                }
            }
            for auxiliary in &profile.auxiliary {
                assert!(
                    seen.insert(auxiliary.program.clone()),
                    "duplicate program name {}",
                    auxiliary.program
                );
            }
        }
    }

    #[test]
    fn every_profile_program_exists_in_the_bpf_object() {
        use object::{Object, ObjectSymbol};
        // The checked-in object is what ships when no BPF toolchain is
        // available, so a profile naming a program the object does not
        // define would fail on every host at attach time.
        let bytes = include_bytes!("../../bpf/tls.bpf.o");
        let file = object::read::File::parse(&bytes[..]).expect("tls.bpf.o is an ELF object");
        let programs: std::collections::HashSet<String> = file
            .symbols()
            .filter_map(|symbol| symbol.name().ok().map(str::to_string))
            .collect();
        for profile in profiles() {
            for point in &profile.points {
                let mut names = vec![point.entry_program(&profile)];
                if !matches!(profile.runtime, Runtime::Rustls | Runtime::GoTls) {
                    names.push(point.exit_program(&profile));
                }
                for name in names {
                    assert!(
                        programs.contains(&name),
                        "profile {} names `{name}`, which tls.bpf.o does not define",
                        profile.id
                    );
                }
            }
            for auxiliary in &profile.auxiliary {
                assert!(
                    programs.contains(&auxiliary.program),
                    "profile {} names `{}`, which tls.bpf.o does not define",
                    profile.id,
                    auxiliary.program
                );
            }
        }
    }
}
