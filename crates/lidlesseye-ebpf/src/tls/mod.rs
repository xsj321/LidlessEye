//! Unified TLS plaintext observability.
//!
//! The subsystem is independent of [`crate::conntrack`]: it owns its own eBPF
//! object (`bpf/tls.bpf.c`), its own discovery and probe lifecycle, and its
//! own event pipeline. A kernel that rejects the TLS object costs the
//! connection map its plaintext detail and nothing else.
//!
//! ## Layout
//!
//! * [`events`] — the unified `struct tls_event` ABI every adapter emits, and
//!   the user-space decoder and ring-buffer sink.
//! * [`discovery`] — `/proc` and ELF inspection: which TLS runtimes a process
//!   has loaded, with what confidence and compatibility.
//! * [`profiles`] — version-aware probe profiles. A probe is only attached to a
//!   binary whose symbols and ABI match one of them.
//! * [`adapters`] — one module per TLS implementation. Adapters resolve symbols
//!   and decide compatibility; they never share code paths that assume one
//!   runtime's ABI equals another's.
//! * [`manager`] — discovery-driven lifecycle: attach when a compatible runtime
//!   appears, detach when it goes away, and report every state honestly.
//! * [`correlation`] — socket and TLS object correlation helpers.
//! * [`capture`] — runtime capture policy derived from the configuration.
//! * [`l7`] — the bridge from plaintext events into the existing protocol
//!   parsers, and the gate that keeps TLS ciphertext out of them.
//!
//! Everything in this module tree is platform independent except the Linux
//! eBPF plumbing, which is gated with `#[cfg(target_os = "linux")]`.

pub mod adapters;
pub mod capture;
pub mod correlation;
pub mod discovery;
pub mod events;
pub mod l7;
pub mod manager;
pub mod profiles;
pub mod security;

pub use capture::TlsConfig;
pub use manager::{TlsHandle, TlsRecord, TlsRuntimeInfo, TlsStartError, start};
