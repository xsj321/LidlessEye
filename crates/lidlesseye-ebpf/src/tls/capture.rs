//! Capture policy and the unified TLS configuration.
//!
//! One struct describes every knob the subsystem understands. The defaults are
//! bounded: compatible probes are enabled by default, plaintext is never
//! persisted, and inbound and outbound capture are independently configurable.

use std::time::Duration;

/// Which TLS implementations the manager may attach to. A runtime whose flag
/// is false is still detected and reported, never attached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeSelection {
    pub openssl: bool,
    pub boringssl: bool,
    pub libressl: bool,
    pub gotls: bool,
    pub rustls: bool,
    pub gnutls: bool,
    pub nss: bool,
    pub wolfssl: bool,
    pub mbedtls: bool,
    pub awslc: bool,
}

impl Default for ProbeSelection {
    fn default() -> Self {
        // The manager checks for a matching ABI profile before attaching.
        ProbeSelection {
            openssl: true,
            boringssl: true,
            libressl: true,
            gotls: true,
            rustls: true,
            gnutls: true,
            nss: true,
            wolfssl: true,
            mbedtls: true,
            awslc: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryConfig {
    /// Restrict discovery to these process IDs when supplied.
    pub pids: Option<Vec<u32>>,
    /// How often running processes are re-scanned.
    pub interval: Duration,
    pub detect_static_linking: bool,
    pub detect_dynamic_libraries: bool,
}

impl Default for DiscoveryConfig {
    fn default() -> Self {
        DiscoveryConfig {
            pids: None,
            interval: Duration::from_secs(30),
            detect_static_linking: true,
            detect_dynamic_libraries: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CaptureOptions {
    /// A probe that is attached captures only when this is true. It lets an
    /// operator detect and attach without shipping plaintext.
    pub default_enabled: bool,
    pub max_payload_size: usize,
    /// 0.0 to 1.0; 1.0 emits every eligible event.
    pub sample_rate: f64,
    /// Minimum spacing between events for one TLS connection; zero disables.
    pub min_gap: Duration,
    pub capture_inbound: bool,
    pub capture_outbound: bool,
}

impl Default for CaptureOptions {
    fn default() -> Self {
        CaptureOptions {
            default_enabled: true,
            max_payload_size: 2048,
            sample_rate: 1.0,
            min_gap: Duration::ZERO,
            capture_inbound: true,
            capture_outbound: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LimitsConfig {
    pub max_probes_per_process: usize,
    pub max_pending_events: usize,
    pub max_capture_bytes_per_second: u64,
    /// Process names (basename of `/proc/<pid>/exe`) never instrumented.
    pub excluded_processes: Vec<String>,
}

impl Default for LimitsConfig {
    fn default() -> Self {
        LimitsConfig {
            // The largest adapter (OpenSSL / BoringSSL / AWS-LC) owns ten
            // links: four I/O points with entry and return probes plus the
            // two correlation probes. Leave room for a process that links
            // two TLS stacks at once.
            max_probes_per_process: 24,
            max_pending_events: 8192,
            max_capture_bytes_per_second: 1_048_576,
            excluded_processes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityConfig {
    pub redact_credentials: bool,
    pub redact_authorization_headers: bool,
    pub redact_sql_parameters: bool,
    pub disable_payload_persistence: bool,
}

impl Default for SecurityConfig {
    fn default() -> Self {
        SecurityConfig {
            redact_credentials: true,
            redact_authorization_headers: true,
            redact_sql_parameters: true,
            disable_payload_persistence: true,
        }
    }
}

/// Unified TLS configuration. Mirrors the `tls:` block of the issue.
#[derive(Debug, Clone, PartialEq)]
pub struct TlsConfig {
    pub enabled: bool,
    pub discovery: DiscoveryConfig,
    pub capture: CaptureOptions,
    pub probes: ProbeSelection,
    pub limits: LimitsConfig,
    pub security: SecurityConfig,
}

impl Default for TlsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            discovery: DiscoveryConfig::default(),
            capture: CaptureOptions::default(),
            probes: ProbeSelection::default(),
            limits: LimitsConfig::default(),
            security: SecurityConfig::default(),
        }
    }
}

fn capture_enabled(primary: Option<&str>, legacy: Option<&str>) -> bool {
    primary.or(legacy).is_none_or(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    })
}

impl TlsConfig {
    /// The canonical switch takes precedence over the older SSL uprobe alias.
    pub fn from_env() -> Self {
        let primary = std::env::var("LIDLESSEYE_TLS").ok();
        let legacy = std::env::var("LIDLESSEYE_SSL_UPROBE").ok();
        let enabled = capture_enabled(primary.as_deref(), legacy.as_deref());
        let mut config = TlsConfig {
            enabled,
            ..TlsConfig::default()
        };
        if let Ok(value) = std::env::var("LIDLESSEYE_TLS_MAX_PAYLOAD")
            && let Ok(bytes) = value.parse::<usize>()
        {
            config.capture.max_payload_size = bytes.clamp(1, crate::tls::events::SAMPLE);
        }
        if let Ok(value) = std::env::var("LIDLESSEYE_TLS_SAMPLE_RATE")
            && let Ok(rate) = value.parse::<f64>()
        {
            config.capture.sample_rate = rate.clamp(0.0, 1.0);
        }
        config
    }

    /// Clamp every knob into the range the kernel program can honour, and
    /// translate the capture policy into the global tunables of `tls.bpf.c`.
    pub fn kernel_tunables(&self) -> KernelTunables {
        let max_payload = self
            .capture
            .max_payload_size
            .clamp(1, crate::tls::events::SAMPLE);
        let sample_percent = (self.capture.sample_rate.clamp(0.0, 1.0) * 100.0).round() as u32;
        KernelTunables {
            min_gap_ns: self.capture.min_gap.as_nanos().min(u128::from(u64::MAX)) as u64,
            sample_percent: sample_percent.min(100),
            max_payload: max_payload as u32,
            capture_outbound: u32::from(
                self.capture.capture_outbound && self.capture.default_enabled,
            ),
            capture_inbound: u32::from(
                self.capture.capture_inbound && self.capture.default_enabled,
            ),
        }
    }
}

/// Values written into the BPF program's read-only globals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KernelTunables {
    pub min_gap_ns: u64,
    pub sample_percent: u32,
    pub max_payload: u32,
    pub capture_outbound: u32,
    pub capture_inbound: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_is_enabled_and_defaults_are_bounded() {
        let config = TlsConfig::default();
        assert!(config.enabled);
        assert!(config.security.disable_payload_persistence);
        assert_eq!(config.discovery.interval, Duration::from_secs(30));
        let tunables = config.kernel_tunables();
        assert_eq!(tunables.max_payload, 2048);
        assert_eq!(tunables.capture_outbound, 1);
        assert_eq!(tunables.capture_inbound, 1);
        assert_eq!(tunables.min_gap_ns, 0);
        assert_eq!(tunables.sample_percent, 100);
    }

    #[test]
    fn environment_switches_can_disable_capture() {
        assert!(capture_enabled(None, None));
        assert!(!capture_enabled(None, Some("0")));
        assert!(!capture_enabled(Some("false"), Some("1")));
        assert!(capture_enabled(Some("yes"), Some("0")));
        assert!(capture_enabled(None, Some("TRUE")));
        assert!(!capture_enabled(Some("invalid"), None));
    }

    #[test]
    fn a_disabled_capture_still_attaches_but_emits_nothing() {
        let mut config = TlsConfig::default();
        config.capture.default_enabled = false;
        let tunables = config.kernel_tunables();
        assert_eq!(tunables.capture_outbound, 0);
        assert_eq!(tunables.capture_inbound, 0);
    }

    #[test]
    fn payload_size_and_rate_are_clamped() {
        let mut config = TlsConfig::default();
        config.capture.max_payload_size = 1_000_000;
        config.capture.sample_rate = 2.0;
        let tunables = config.kernel_tunables();
        assert_eq!(tunables.max_payload, crate::tls::events::SAMPLE as u32);
        assert_eq!(tunables.sample_percent, 100);
    }

    #[test]
    fn direction_flags_follow_the_capture_options() {
        let mut config = TlsConfig::default();
        config.capture.capture_inbound = false;
        config.capture.capture_outbound = false;
        let tunables = config.kernel_tunables();
        assert_eq!(tunables.capture_inbound, 0);
        assert_eq!(tunables.capture_outbound, 0);
    }
}
