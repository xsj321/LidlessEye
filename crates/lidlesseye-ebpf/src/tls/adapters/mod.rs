//! TLS implementation adapters.
//!
//! Each adapter module owns the probe profiles and the ABI contract of one TLS
//! implementation. Adapters only describe *what* to attach and how to read the
//! result; the lifecycle is owned by [`crate::tls::manager`], and the kernel
//! programs live in `bpf/tls.bpf.c` behind a fixed program-name scheme
//! (`tls_<prefix>_<api>_enter` / `tls_<prefix>_<api>_exit`).
//!
//! Only adapters whose ABI has been validated carry profiles. A runtime that is
//! detected but has no validated profile is reported as unsupported by
//! discovery and is never attached.

pub mod openssl;
