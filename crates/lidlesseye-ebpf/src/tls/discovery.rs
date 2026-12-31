//! TLS runtime discovery through `/proc` and ELF metadata.
//!
//! Discovery answers two separate questions and never conflates them:
//!
//! 1. *What is there?* Which TLS implementations a process has loaded,
//!    identified from mapped library names, ELF SONAME/build-id/symbols and —
//!    when symbols are present — statically linked binaries.
//! 2. *Can it be instrumented?* Whether a validated probe profile exists for
//!    that runtime, architecture and ABI.
//!
//! A runtime can be detected with high confidence and still be unsupported;
//! the report keeps both facts. Processes are identified by `(pid, start_time)`
//! so a recycled PID is a different process.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::tls::capture::{DiscoveryConfig, ProbeSelection};
use crate::tls::events::Runtime;
use crate::tls::profiles::{self, ProbeProfile};

const GO_TLS_WRITE: &str = "crypto/tls.(*Conn).Write";

/// Identity of a process that survives PID reuse: the start time from
/// `/proc/<pid>/stat` (field 22, clock ticks since boot).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ProcessKey {
    pub pid: u32,
    pub start_time: u64,
}

/// How a TLS runtime was found in a process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Linking {
    Dynamic,
    Static,
}

/// Confidence that the runtime identification is correct. Separate from
/// whether probes can attach to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Confidence {
    /// Only a weak hint (for example a mapped file name).
    Low,
    /// A library or binary with matching metadata but no verified symbols.
    Medium,
    /// Symbols or build-id metadata positively identify the runtime.
    High,
}

/// Where the TLS code lives for a discovered runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageInfo {
    /// Path as the inspected process sees it, for reporting.
    pub path: PathBuf,
    /// Path this process can open to read the image and attach a uprobe to
    /// it. For a process in another mount namespace that is
    /// `/proc/<pid>/root/<path>`, which is also the file the kernel resolves
    /// the uprobe offset against; the visible path may not exist here.
    pub attach_path: PathBuf,
    /// ELF SONAME when the file is readable and declares one.
    pub soname: Option<String>,
    /// Hex build-id from the ELF note, when present.
    pub build_id: Option<String>,
    pub linking: Linking,
    /// Symbols from the dynamic and (for static binaries) static tables that
    /// the profile validation looks at.
    pub symbols: Vec<String>,
    /// File offset of a stripped Go TLS writer resolved from its Go function table.
    pub go_tls_offset: Option<u64>,
    /// Numeric release version read from symbol-version definitions, when
    /// the image declares one (for example `3.0.0` for OpenSSL 3.0.x).
    pub version: Option<String>,
}

/// One TLS runtime found in one process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedRuntime {
    pub runtime: Runtime,
    /// Version string when the binary reveals one (for example `OPENSSL_3.0.0`
    /// from a symbol version), otherwise `None`.
    pub version: Option<String>,
    pub confidence: Confidence,
    pub images: Vec<ImageInfo>,
}

/// What discovery found for one process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessReport {
    pub key: ProcessKey,
    pub comm: String,
    pub exe: Option<PathBuf>,
    pub runtimes: Vec<DetectedRuntime>,
}

/// Which runtimes have a validated probe profile on this build.
pub fn is_supported(runtime: Runtime) -> bool {
    !profiles::for_runtime(runtime).is_empty()
}

/// Resolve the profile a detected runtime matches on this architecture.
///
/// Matching is exact: the image must expose every required symbol of the
/// profile. A partial symbol table never selects a profile.
pub fn matching_profile(
    detected: &DetectedRuntime,
    arch: &str,
) -> Option<(ProbeProfile, ImageInfo)> {
    matching_profiles(detected, arch).into_iter().next()
}

/// Select one compatible profile for each mapped image.
pub(crate) fn matching_profiles(
    detected: &DetectedRuntime,
    arch: &str,
) -> Vec<(ProbeProfile, ImageInfo)> {
    let candidates = profiles::for_runtime(detected.runtime);
    let mut matches = Vec::new();
    for image in &detected.images {
        for profile in &candidates {
            if !profile.supports_arch(arch) {
                continue;
            }
            if detected.runtime == Runtime::Rustls {
                if let Some(symbol) = image.symbols.iter().find(|s| rustls_writer_symbol(s)) {
                    let mut resolved = profile.clone();
                    resolved.points[0].symbol = symbol.clone();
                    matches.push((resolved, image.clone()));
                    break;
                }
                continue;
            }
            let required = profile.required_symbols();
            if required
                .iter()
                .all(|symbol| image.symbols.iter().any(|exported| exported == symbol))
            {
                matches.push((profile.clone(), image.clone()));
                break;
            }
        }
    }
    matches
}

/// Match the native rustls plaintext writer, excluding ciphertext transport
/// methods and similarly named application types. Rust symbols must be present.
fn rustls_writer_symbol(symbol: &str) -> bool {
    if !symbol.contains("rustls") || !symbol.contains("Writer") {
        return false;
    }
    let name = rustc_demangle::try_demangle(symbol)
        .map(|s| format!("{s:#}"))
        .unwrap_or_default();
    name == "<rustls::conn::connection::Writer as std::io::Write>::write"
        || name == "<rustls::conn::Writer as std::io::Write>::write"
}

/// Classify a mapped file name as one of the TLS runtimes this build knows.
///
/// The order matters: `libssl.so` is OpenSSL on Linux but can also be a
/// LibreSSL or BoringSSL build. Those need symbol-level confirmation, which
/// `classify_symbols` does after the file is opened.
pub fn classify_library_name(name: &str) -> Option<(Runtime, Confidence)> {
    let base = Path::new(name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(name);
    if base.starts_with("libssl.so") {
        return Some((Runtime::OpenSsl, Confidence::Medium));
    }
    if base.starts_with("libcrypto.so") {
        return Some((Runtime::OpenSsl, Confidence::Low));
    }
    if base.starts_with("libboringssl.so") {
        return Some((Runtime::BoringSsl, Confidence::Medium));
    }
    if base.starts_with("libtls.so") {
        return Some((Runtime::LibreSsl, Confidence::Medium));
    }
    if base.starts_with("libgnutls.so") {
        return Some((Runtime::GnuTls, Confidence::Medium));
    }
    if base.starts_with("libnss3.so") || base.starts_with("libnspr4.so") {
        return Some((Runtime::Nss, Confidence::Medium));
    }
    if base.starts_with("libwolfssl.so") {
        return Some((Runtime::WolfSsl, Confidence::Medium));
    }
    if base.starts_with("libmbedtls.so") {
        return Some((Runtime::MbedTls, Confidence::Medium));
    }
    if base.starts_with("libaws-lc.so") || base.starts_with("libawslc.so") {
        return Some((Runtime::AwsLc, Confidence::Medium));
    }
    None
}

/// Refine a name-based classification using the symbols actually exported by
/// the image. `libssl.so` may be an OpenSSL, BoringSSL or LibreSSL build; only
/// the exported API can tell them apart.
pub fn classify_by_symbols(symbols: &[String]) -> Option<(Runtime, Confidence)> {
    let has = |name: &str| symbols.iter().any(|symbol| symbol == name);
    // BoringSSL and AWS-LC expose SSL_* like OpenSSL, but each ships symbols
    // the others do not.
    if symbols.iter().any(|symbol| symbol.starts_with("BORSSL_")) {
        return Some((Runtime::BoringSsl, Confidence::High));
    }
    if symbols
        .iter()
        .any(|symbol| symbol.starts_with("aws_lc_") || symbol == "AWSLC_version_number")
    {
        return Some((Runtime::AwsLc, Confidence::High));
    }
    if symbols
        .iter()
        .any(|symbol| symbol == "LIBRESSL_version_number")
    {
        return Some((Runtime::LibreSsl, Confidence::High));
    }
    // `SSL_CTX_new` is exported by every OpenSSL fork, so it proves nothing
    // about which implementation owns it; `OPENSSL_init_ssl` is the OpenSSL
    // entry point (BoringSSL, LibreSSL and AWS-LC were matched above).
    if has("OPENSSL_init_ssl") {
        return Some((Runtime::OpenSsl, Confidence::High));
    }
    if has("gnutls_global_init") {
        return Some((Runtime::GnuTls, Confidence::High));
    }
    if has("PR_Write") && has("PR_Read") {
        return Some((Runtime::Nss, Confidence::High));
    }
    if has("wolfSSL_Init") {
        return Some((Runtime::WolfSsl, Confidence::High));
    }
    if has("mbedtls_ssl_init") {
        return Some((Runtime::MbedTls, Confidence::High));
    }
    if symbols.iter().any(|s| rustls_writer_symbol(s)) {
        return Some((Runtime::Rustls, Confidence::High));
    }
    if has(GO_TLS_WRITE) {
        return Some((Runtime::GoTls, Confidence::High));
    }
    None
}

/// Scan every process visible in `/proc`.
pub fn scan_processes(config: &DiscoveryConfig) -> Vec<ProcessReport> {
    let mut reports = Vec::new();
    let probe_symbols = probe_symbols();
    if let Some(pids) = &config.pids {
        for &pid in pids {
            if let Some(report) = inspect_process_with_symbols(pid, config, &probe_symbols) {
                reports.push(report);
            }
        }
        return reports;
    }
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return reports;
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if let Some(report) = inspect_process_with_symbols(pid, config, &probe_symbols) {
            reports.push(report);
        }
    }
    reports.sort_by_key(|report| report.key);
    reports
}

/// Inspect one process. Returns `None` when the process disappeared while it
/// was being read.
pub fn inspect_process(pid: u32, config: &DiscoveryConfig) -> Option<ProcessReport> {
    inspect_process_with_symbols(pid, config, &probe_symbols())
}

fn inspect_process_with_symbols(
    pid: u32,
    config: &DiscoveryConfig,
    probe_symbols: &HashSet<String>,
) -> Option<ProcessReport> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let start_time = parse_start_time(&stat)?;
    let comm = parse_comm(&stat).unwrap_or_default();
    let exe_link = PathBuf::from(format!("/proc/{pid}/exe"));
    let exe = std::fs::read_link(&exe_link).ok();
    let root = PathBuf::from(format!("/proc/{pid}/root"));

    let mut by_runtime: BTreeMap<u32, DetectedRuntime> = BTreeMap::new();
    if config.detect_dynamic_libraries {
        let mut visited = HashSet::new();
        for (path, _) in mapped_files(pid) {
            let Some((runtime, name_confidence)) = classify_library_name(&path.to_string_lossy())
            else {
                continue;
            };
            if !visited.insert(path.clone()) {
                continue;
            }
            let host_path = resolve_path(&root, &path);
            let info = inspect_elf_with_symbols(
                &host_path,
                path.clone(),
                Linking::Dynamic,
                Some(probe_symbols),
            );
            let (runtime, confidence) = match &info {
                Some(info) if !info.symbols.is_empty() => {
                    classify_by_symbols(&info.symbols).unwrap_or((runtime, name_confidence))
                }
                _ => (runtime, name_confidence),
            };
            let version = info.as_ref().and_then(|i| i.version.clone());
            let entry = by_runtime
                .entry(runtime.to_wire())
                .or_insert_with(|| DetectedRuntime {
                    runtime,
                    version: None,
                    confidence,
                    images: Vec::new(),
                });
            if confidence > entry.confidence {
                entry.confidence = confidence;
            }
            if entry.version.is_none() {
                entry.version = version;
            }
            if let Some(info) = info {
                entry.images.push(info);
            }
        }
    }
    if config.detect_static_linking
        && let Some(exe_path) = &exe
        && let Some(info) = inspect_elf_with_symbols(
            &exe_link,
            exe_path.clone(),
            Linking::Static,
            Some(probe_symbols),
        )
        && let Some((runtime, confidence)) = classify_by_symbols(&info.symbols)
    {
        let version = info.version.clone();
        let entry = by_runtime
            .entry(runtime.to_wire())
            .or_insert_with(|| DetectedRuntime {
                runtime,
                version: None,
                confidence,
                images: Vec::new(),
            });
        if confidence > entry.confidence {
            entry.confidence = confidence;
        }
        if entry.version.is_none() {
            entry.version = version;
        }
        entry.images.push(info);
    }

    let mut runtimes: Vec<DetectedRuntime> = by_runtime.into_values().collect();
    for runtime in &mut runtimes {
        runtime.images.sort_by(|a, b| a.path.cmp(&b.path));
        runtime.images.dedup_by(|a, b| a.path == b.path);
    }
    Some(ProcessReport {
        key: ProcessKey { pid, start_time },
        comm,
        exe,
        runtimes,
    })
}

/// `field 22` of `/proc/<pid>/stat`: process start time in clock ticks.
///
/// The comm field can contain spaces and parentheses, so the fields after the
/// last `)` are split from there.
pub fn parse_start_time(stat: &str) -> Option<u64> {
    let close = stat.rfind(')')?;
    let rest = stat.get(close + 1..)?.trim_start();
    let fields: Vec<&str> = rest.split_whitespace().collect();
    // After comm: state is field 3 (index 0 here), so starttime (field 22)
    // is index 19.
    fields.get(19)?.parse().ok()
}

/// `comm` field of `/proc/<pid>/stat`, between the first `(` and last `)`.
pub fn parse_comm(stat: &str) -> Option<String> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    stat.get(open + 1..close).map(str::to_string)
}

/// File-backed mappings of a process, from `/proc/<pid>/maps`.
///
/// Returns `(path, file_offset)`. The kernel prints the offset in hex.
pub fn mapped_files(pid: u32) -> Vec<(PathBuf, u64)> {
    let Ok(maps) = std::fs::read_to_string(format!("/proc/{pid}/maps")) else {
        return Vec::new();
    };
    parse_maps(&maps)
}

/// Parse the output of `/proc/<pid>/maps` into `(path, offset)` pairs.
pub fn parse_maps(maps: &str) -> Vec<(PathBuf, u64)> {
    let mut files = Vec::new();
    for line in maps.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 6 {
            continue;
        }
        let offset = fields[2];
        let _dev = fields[3];
        let _inode = fields[4];
        // The path is the sixth field; it may itself contain spaces, so it is
        // taken from the original line rather than from the split fields.
        let path = fields[5..].join(" ");
        // A deleted or anonymous mapping has no usable path.
        if !path.starts_with('/') || path.contains(" (deleted)") {
            continue;
        }
        let Ok(offset) = u64::from_str_radix(offset, 16) else {
            continue;
        };
        files.push((PathBuf::from(path), offset));
    }
    files
}

/// A path as seen inside the process's mount namespace, resolved against
/// `/proc/<pid>/root` so containerized processes are inspected correctly.
pub fn resolve_path(root: &Path, path: &Path) -> PathBuf {
    let relative = path.strip_prefix("/").unwrap_or(path);
    // Always resolve inside the process's root. Falling back to the host path
    // would inspect (and later attach to) a host image the process never
    // mapped when a container file is missing from `/proc/<pid>/root`.
    root.join(relative)
}

/// Read ELF metadata and symbols of a library or binary. Returns `None` when
/// the file is not a readable ELF image.
pub fn inspect_elf(host_path: &Path, visible_path: PathBuf, linking: Linking) -> Option<ImageInfo> {
    inspect_elf_with_symbols(host_path, visible_path, linking, None)
}

fn probe_symbols() -> HashSet<String> {
    let mut names: HashSet<_> = [
        "AWSLC_version_number",
        "LIBRESSL_version_number",
        "OPENSSL_init_ssl",
        "gnutls_global_init",
        "PR_Write",
        "PR_Read",
        "wolfSSL_Init",
        "mbedtls_ssl_init",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    for profile in profiles::profiles() {
        names.extend(profile.points.into_iter().map(|point| point.symbol));
        names.extend(profile.auxiliary.into_iter().map(|point| point.symbol));
    }
    names
}

fn inspect_elf_with_symbols(
    host_path: &Path,
    visible_path: PathBuf,
    linking: Linking,
    probe_symbols: Option<&HashSet<String>>,
) -> Option<ImageInfo> {
    let file = std::fs::File::open(host_path).ok()?;
    // The static scan sees hundreds of executables. A mapped ELF lets the
    // parser borrow symbol names from its string table instead of allocating
    // and caching each name it sees, nearly all of which are not TLS symbols.
    #[cfg(target_os = "linux")]
    if linking == Linking::Static
        && probe_symbols.is_some()
        && let Some(mapped) = crate::module::Mapped::open(&file)
    {
        return read_elf(
            mapped.as_ref(),
            host_path,
            visible_path,
            linking,
            probe_symbols,
        );
    }
    // Pull metadata and symbol sections on demand. Debug sections and large
    // executable segments are irrelevant to discovery.
    let bytes = object::read::ReadCache::new(file);
    read_elf(&bytes, host_path, visible_path, linking, probe_symbols)
}

fn read_elf<'a, R: object::read::ReadRef<'a>>(
    bytes: R,
    host_path: &Path,
    visible_path: PathBuf,
    linking: Linking,
    probe_symbols: Option<&HashSet<String>>,
) -> Option<ImageInfo> {
    use object::{Object, ObjectSection, ObjectSymbol};
    let file = object::read::File::parse(bytes).ok()?;
    let dynstr = file
        .section_by_name(".dynstr")
        .and_then(|section| section.data().ok())
        .unwrap_or(&[]);
    let soname = file
        .section_by_name(".dynamic")
        .and_then(|section| section.data().ok())
        .and_then(|dynamic| extract_soname(dynamic, dynstr));
    let declared_versions = version_definitions(&file);
    let build_id = file.build_id().ok().flatten().map(|id| {
        id.iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    });
    let mut symbols: Vec<String> = Vec::new();
    for symbol in file.dynamic_symbols().chain(file.symbols()) {
        if !symbol.is_undefined()
            && let Ok(name) = symbol.name()
            && !name.is_empty()
            && probe_symbols.is_none_or(|names| {
                names.contains(name)
                    || name.starts_with("OPENSSL_")
                    || name.starts_with("BORSSL_")
                    || name.starts_with("aws_lc_")
                    || rustls_writer_symbol(name)
            })
        {
            symbols.push(name.to_string());
        }
    }
    #[cfg(target_os = "linux")]
    let go_tls_offset =
        if linking == Linking::Static && !symbols.iter().any(|symbol| symbol == GO_TLS_WRITE) {
            stripped_go_tls_offset(&file)
        } else {
            None
        };
    #[cfg(not(target_os = "linux"))]
    let go_tls_offset = None;
    if go_tls_offset.is_some() {
        symbols.push(GO_TLS_WRITE.to_owned());
    }
    symbols.sort();
    symbols.dedup();
    let version = version_from_names(declared_versions.iter().chain(symbols.iter()));
    Some(ImageInfo {
        path: visible_path,
        attach_path: host_path.to_path_buf(),
        soname,
        build_id,
        linking,
        symbols,
        go_tls_offset,
        version,
    })
}

#[cfg(target_os = "linux")]
fn stripped_go_tls_offset<'a, R: object::read::ReadRef<'a>>(
    file: &object::read::File<'a, R>,
) -> Option<u64> {
    use object::{Object, ObjectSection, ObjectSegment};
    if file.architecture() != object::Architecture::X86_64 {
        return None;
    }
    let section = file.section_by_name(".gopclntab").or_else(|| {
        file.sections().find(|section| {
            section
                .name()
                .is_ok_and(|name| name.ends_with(".gopclntab"))
        })
    })?;
    // Bound transient memory on hosts that scan many stripped executables.
    if section.size() > 32 * 1024 * 1024 {
        return None;
    }
    let text = file.section_by_name(".text")?.address();
    let entry =
        crate::gopclntab::GoTable::parse(section.data().ok()?, text)?.entry_of(GO_TLS_WRITE)?;
    file.segments().find_map(|segment| {
        if !matches!(segment.flags(), object::SegmentFlags::Elf { p_flags, .. } if p_flags.contains(object::elf::PF_X))
        {
            return None;
        }
        let (offset, size) = segment.file_range();
        let relative = entry.checked_sub(segment.address())?;
        (relative < size).then(|| offset.checked_add(relative))?
    })
}

/// Extract `DT_SONAME` from a raw `.dynamic` section and the matching
/// `.dynstr` table.
///
/// The dynamic table is an array of `(d_tag, d_val)` pairs; `DT_SONAME` (14)
/// carries a string-table offset into `.dynstr`. Both tables are taken from
/// the same ELF image, so the offset is resolved against the actual bytes.
fn extract_soname(dynamic: &[u8], dynstr: &[u8]) -> Option<String> {
    const DT_NULL: u64 = 0;
    const DT_SONAME: u64 = 14;
    let mut soname_offset = None;
    for chunk in dynamic.as_chunks::<16>().0 {
        let tag = u64::from_le_bytes(chunk[0..8].try_into().ok()?);
        let value = u64::from_le_bytes(chunk[8..16].try_into().ok()?);
        if tag == DT_NULL {
            break;
        }
        if tag == DT_SONAME {
            soname_offset = Some(value);
            break;
        }
    }
    let offset = soname_offset? as usize;
    let rest = dynstr.get(offset..)?;
    let end = rest.iter().position(|byte| *byte == 0)?;
    let name = std::str::from_utf8(&rest[..end]).ok()?.trim();
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

/// Pull a runtime version from the symbols and symbol-version strings of a
/// library.
///
/// OpenSSL libraries carry versioned symbols such as `OPENSSL_3.0.0` in their
/// version-definition section; those are read separately from the symbol
/// names (which are unversioned). Only a string that names a real OpenSSL
/// release is returned: a bare `OPENSSL_init_ssl` symbol is an API name, not
/// a version, and must never be reported as one.
pub fn version_from_symbols(symbols: Option<&[String]>) -> Option<String> {
    version_from_names(symbols?)
}

/// Same as [`version_from_symbols`], for any iterator of candidate names
/// (exported symbols, version definitions, soname suffixes).
pub fn version_from_names<I, S>(names: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut best: Option<(u32, String)> = None;
    for name in names {
        let name = name.as_ref();
        let Some(raw) = name.strip_prefix("OPENSSL_") else {
            continue;
        };
        let Some((major, minor, patch)) = parse_release(raw) else {
            continue;
        };
        let score = major * 1_000_000 + minor * 1_000 + patch;
        if best.as_ref().is_none_or(|(current, _)| score > *current) {
            best = Some((score, format!("{major}.{minor}.{patch}")));
        }
    }
    best.map(|(_, version)| version)
}

/// Parse `3.0.0`, `3.0.0-alpha1` or `3_0_0` into a numeric triple. Only the
/// numeric release is returned; pre-release tags are dropped so two builds of
/// the same release compare equal.
fn parse_release(raw: &str) -> Option<(u32, u32, u32)> {
    let head = raw.split(['-', '_']).next().unwrap_or(raw);
    let mut parts = head.split(['.', '_']);
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    if parts.next().is_some() {
        return None;
    }
    // `OPENSSL_init_ssl` is not a release: its first component is not a
    // number. `OPENSSL_1_1_0` style names are accepted.
    if major == 0 && minor == 0 && patch == 0 {
        return None;
    }
    Some((major, minor, patch))
}

/// Version strings declared by the ELF's symbol-version definitions
/// (`.gnu.version_d`). This is where OpenSSL's `OPENSSL_3.0.0` style names
/// live: the exported symbols themselves are unversioned in `.dynsym`.
fn version_definitions<'a, R: object::read::ReadRef<'a>>(
    file: &object::read::File<'a, R>,
) -> Vec<String> {
    use object::{Object, ObjectSection};
    let mut versions = Vec::new();
    let Some(section) = file.section_by_name(".gnu.version_d") else {
        return versions;
    };
    let Ok(data) = section.data() else {
        return versions;
    };
    let Some(dynstr) = file
        .section_by_name(".dynstr")
        .and_then(|section| section.data().ok())
    else {
        return versions;
    };
    // Elf_Verdef: vd_version(2) vd_flags(2) vd_ndx(2) vd_cnt(2) vd_hash(4)
    // vd_aux(4) vd_next(4); then vd_aux entries: vda_name(4) vda_next(4).
    let mut offset = 0usize;
    while offset + 20 <= data.len() {
        let aux = u32::from_le_bytes(data[offset + 12..offset + 16].try_into().unwrap_or([0; 4]))
            as usize;
        let next = u32::from_le_bytes(data[offset + 16..offset + 20].try_into().unwrap_or([0; 4]))
            as usize;
        let name_offset = u32::from_le_bytes(
            data[offset + aux..offset + aux + 4]
                .try_into()
                .unwrap_or([0; 4]),
        ) as usize;
        if let Some(rest) = dynstr.get(name_offset..)
            && let Some(end) = rest.iter().position(|byte| *byte == 0)
            && let Ok(name) = std::str::from_utf8(&rest[..end])
        {
            versions.push(name.to_string());
        }
        if next == 0 {
            break;
        }
        offset += next;
    }
    versions
}

/// Excluded process names from the limits configuration.
pub fn is_excluded(report: &ProcessReport, exclusions: &[String]) -> bool {
    exclusions.iter().any(|excluded| {
        report.comm == *excluded
            || report
                .exe
                .as_ref()
                .and_then(|path| path.file_name())
                .and_then(|name| name.to_str())
                .is_some_and(|name| name == excluded)
    })
}

/// Process reports filtered by the probe selection: only runtimes the operator
/// enabled are returned.
pub fn selected<'a>(
    report: &'a ProcessReport,
    selection: &ProbeSelection,
) -> Vec<&'a DetectedRuntime> {
    report
        .runtimes
        .iter()
        .filter(|runtime| match runtime.runtime {
            Runtime::OpenSsl => selection.openssl,
            Runtime::BoringSsl => selection.boringssl,
            Runtime::LibreSsl => selection.libressl,
            Runtime::GoTls => selection.gotls,
            Runtime::Rustls => selection.rustls,
            Runtime::GnuTls => selection.gnutls,
            Runtime::Nss => selection.nss,
            Runtime::WolfSsl => selection.wolfssl,
            Runtime::MbedTls => selection.mbedtls,
            Runtime::AwsLc => selection.awslc,
            Runtime::Other(_) => false,
        })
        .collect()
}

/// Seconds since the epoch, for diagnostics timestamps.
pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_comm_with_spaces_and_parentheses_does_not_shift_the_start_time() {
        // Fields after `)` start with state (field 3); starttime is field 22,
        // so it sits at index 19. The filler below has 18 numbers (fields 4
        // through 21) before the starttime.
        let stat =
            "1234 (my (weird) app) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654321 20 21";
        assert_eq!(parse_comm(stat).as_deref(), Some("my (weird) app"));
        assert_eq!(parse_start_time(stat), Some(987654321));
    }

    #[test]
    fn maps_are_parsed_with_offsets_and_anonymous_entries_skipped() {
        let maps = "\
7f00-7f10 r-xp 00000000 fd:01 123 /usr/lib/x86_64-linux-gnu/libssl.so.3
7f10-7f20 r--p 00010000 fd:01 123 /usr/lib/x86_64-linux-gnu/libssl.so.3
7f20-7f30 rw-p 00000000 00:00 0
7f30-7f40 r-xp 00000000 fd:01 456 /tmp/libssl.so.3 (deleted)";
        let files = parse_maps(maps);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].1, 0);
        assert_eq!(files[1].1, 0x10000);
    }

    #[test]
    fn a_missing_container_file_never_resolves_to_the_host_path() {
        let resolved = resolve_path(
            Path::new("/proc/1234/root"),
            Path::new("/usr/lib/libssl.so.3"),
        );
        assert_eq!(
            resolved,
            PathBuf::from("/proc/1234/root/usr/lib/libssl.so.3")
        );
    }

    #[test]
    fn library_names_classify_to_the_expected_runtimes() {
        assert_eq!(
            classify_library_name("/usr/lib/libssl.so.3").map(|(runtime, _)| runtime),
            Some(Runtime::OpenSsl)
        );
        assert_eq!(
            classify_library_name("libgnutls.so.30").map(|(runtime, _)| runtime),
            Some(Runtime::GnuTls)
        );
        assert_eq!(
            classify_library_name("libwolfssl.so").map(|(runtime, _)| runtime),
            Some(Runtime::WolfSsl)
        );
        assert_eq!(classify_library_name("libz.so.1"), None);
    }

    #[test]
    fn symbols_refine_a_shared_library_name() {
        let boringssl = vec!["SSL_write".to_string(), "BORSSL_new".to_string()];
        assert_eq!(
            classify_by_symbols(&boringssl).map(|(runtime, _)| runtime),
            Some(Runtime::BoringSsl)
        );
        let openssl = vec!["SSL_write".to_string(), "OPENSSL_init_ssl".to_string()];
        assert_eq!(
            classify_by_symbols(&openssl).map(|(runtime, _)| runtime),
            Some(Runtime::OpenSsl)
        );
        assert_eq!(classify_by_symbols(&["SSL_write".to_string()]), None);
    }

    #[test]
    fn only_runtimes_with_a_profile_are_supported() {
        assert!(is_supported(Runtime::OpenSsl));
        assert!(is_supported(Runtime::BoringSsl));
        assert!(is_supported(Runtime::LibreSsl));
        assert!(is_supported(Runtime::AwsLc));
        assert!(is_supported(Runtime::GnuTls));
        assert!(is_supported(Runtime::Nss));
        assert!(is_supported(Runtime::WolfSsl));
        assert!(is_supported(Runtime::MbedTls));
        assert!(is_supported(Runtime::Rustls));
        assert!(is_supported(Runtime::GoTls));
    }

    #[test]
    fn native_rustls_writer_is_recognized_without_matching_transport() {
        let symbol = "_RNvXs5_NtNtCs6IPB6t8lPaC_6rustls4conn10connectionNtB5_6WriterNtNtCs9k3SxhrAWiO_3std2io5Write5write";
        assert!(rustls_writer_symbol(symbol));
        assert!(!rustls_writer_symbol("rustls_connection_write_tls"));
        assert_eq!(
            classify_by_symbols(&[symbol.into()]),
            Some((Runtime::Rustls, Confidence::High))
        );
    }

    fn detected(runtime: Runtime, symbols: &[&str]) -> DetectedRuntime {
        DetectedRuntime {
            runtime,
            version: None,
            confidence: Confidence::High,
            images: vec![ImageInfo {
                path: PathBuf::from("/usr/lib/libtls.so"),
                attach_path: PathBuf::from("/proc/1234/root/usr/lib/libtls.so"),
                soname: None,
                build_id: None,
                linking: Linking::Dynamic,
                symbols: symbols.iter().map(|symbol| symbol.to_string()).collect(),
                go_tls_offset: None,
                version: None,
            }],
        }
    }

    #[test]
    fn gnutls_matches_without_its_optional_descriptor_setter() {
        let runtime = detected(
            Runtime::GnuTls,
            &["gnutls_record_send", "gnutls_record_recv"],
        );
        let (profile, _) =
            matching_profile(&runtime, std::env::consts::ARCH).expect("gnutls profile");
        assert_eq!(profile.runtime, Runtime::GnuTls);
        assert!(profile.auxiliary.iter().any(|probe| !probe.required));
    }

    #[test]
    fn other_adapters_require_their_io_symbols() {
        let partial = detected(
            Runtime::BoringSsl,
            &["SSL_write", "SSL_read", "SSL_set_fd", "SSL_free"],
        );
        assert!(matching_profile(&partial, std::env::consts::ARCH).is_none());
        let wolfssl = detected(
            Runtime::WolfSsl,
            &[
                "wolfSSL_write",
                "wolfSSL_read",
                "wolfSSL_set_fd",
                "wolfSSL_free",
            ],
        );
        let (profile, _) = matching_profile(&wolfssl, std::env::consts::ARCH)
            .expect("the wolfSSL profile matches its public I/O symbols");
        assert_eq!(profile.runtime, Runtime::WolfSsl);
        assert_eq!(profile.auxiliary.len(), 2);
    }

    #[test]
    fn a_partial_symbol_table_never_selects_a_profile() {
        let detected = DetectedRuntime {
            runtime: Runtime::OpenSsl,
            version: None,
            confidence: Confidence::High,
            images: vec![ImageInfo {
                path: PathBuf::from("/usr/lib/libssl.so.3"),
                attach_path: PathBuf::from("/proc/1234/root/usr/lib/libssl.so.3"),
                soname: None,
                build_id: None,
                linking: Linking::Dynamic,
                symbols: vec!["SSL_write".to_string()],
                go_tls_offset: None,
                version: None,
            }],
        };
        assert!(matching_profile(&detected, std::env::consts::ARCH).is_none());
    }

    #[test]
    fn a_complete_symbol_table_selects_the_profile() {
        let symbols = [
            "SSL_write",
            "SSL_write_ex",
            "SSL_read",
            "SSL_read_ex",
            "SSL_set_fd",
            "SSL_free",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        let detected = DetectedRuntime {
            runtime: Runtime::OpenSsl,
            version: None,
            confidence: Confidence::High,
            images: vec![ImageInfo {
                path: PathBuf::from("/usr/lib/libssl.so.3"),
                attach_path: PathBuf::from("/proc/1234/root/usr/lib/libssl.so.3"),
                soname: None,
                build_id: None,
                linking: Linking::Dynamic,
                symbols,
                go_tls_offset: None,
                version: None,
            }],
        };
        let (profile, _) =
            matching_profile(&detected, std::env::consts::ARCH).expect("a matching profile");
        assert_eq!(profile.runtime, Runtime::OpenSsl);
    }

    #[test]
    fn distinct_images_of_the_same_runtime_are_not_discarded() {
        let mut runtime = detected(
            Runtime::GnuTls,
            &["gnutls_record_send", "gnutls_record_recv"],
        );
        let mut second = runtime.images[0].clone();
        second.path = PathBuf::from("/opt/bundle/libgnutls.so.30");
        runtime.images.push(second);
        let images = matching_profiles(&runtime, std::env::consts::ARCH);
        assert_eq!(images.len(), 2);
        assert_ne!(images[0].1.path, images[1].1.path);
    }
}
