//! TLS implementation adapters.
//!
//! Each adapter module owns the probe profiles and the ABI contract of one TLS
//! implementation. Adapters only describe *what* to attach and how to read the
//! result; the lifecycle is owned by [`crate::tls::manager`], and the kernel
//! programs live in `bpf/tls.bpf.c` behind a fixed program-name scheme
//! (`tls_<prefix>_<api>_enter` / `tls_<prefix>_<api>_exit`).
//!
//! Only adapters with a profile are probed. A runtime that is detected but has
//! no profile (Go's crypto/tls and Rustls keep their plaintext inside the
//! runtime and expose no C ABI to probe) is reported as unsupported and is
//! never attached.

pub mod awslc;
pub mod boringssl;
pub mod gnutls;
pub mod libressl;
pub mod mbedtls;
pub mod nss;
pub mod openssl;
pub mod wolfssl;

use crate::tls::profiles::{AuxiliaryProbe, ProbePoint};

/// Architecture the profiles are described for. The BPF programs read the
/// calling convention of x86_64 and aarch64 Linux; any other architecture
/// matches no profile.
pub(crate) fn current_arch() -> String {
    #[cfg(all(target_arch = "x86_64", target_os = "linux"))]
    {
        "x86_64".to_string()
    }
    #[cfg(all(target_arch = "aarch64", target_os = "linux"))]
    {
        "aarch64".to_string()
    }
    #[cfg(not(all(
        any(target_arch = "x86_64", target_arch = "aarch64"),
        target_os = "linux"
    )))]
    {
        std::env::consts::ARCH.to_string()
    }
}

pub(crate) fn point(symbol: &str, inbound: bool, out_parameter: bool) -> ProbePoint {
    ProbePoint {
        symbol: symbol.to_string(),
        inbound,
        out_parameter,
    }
}

pub(crate) fn auxiliary(symbol: &str, program: &str) -> AuxiliaryProbe {
    AuxiliaryProbe {
        symbol: symbol.to_string(),
        program: program.to_string(),
        required: true,
    }
}
