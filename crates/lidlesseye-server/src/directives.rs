//! Which workloads the operator has switched Go heap profiling on for.
//!
//! Only the Go runtime is offered. The others were removed after measurement:
//! JVM Flight Recorder dumps paused the target for far longer than they were
//! worth, and the userspace allocator reader cost 79 µs per allocation inside
//! the pod. Reading a Go heap still stops that process's scheduler for a few
//! milliseconds per interval, so it stays a per-workload switch rather than
//! something on by default: an empty map means no heap is read at all.
//!
//! One kind, one switch. Older files that named `jvm` or `alloc` are dropped on
//! load rather than migrated, because neither reader exists any more.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};

/// The two runtimes a switch can name.
/// The only kind a switch can name.
pub const KIND_GO_HEAP: &str = "go_heap";

/// The file's contents. A version number because the shape may grow.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    version: u32,
    /// `namespace/workload` -> kind. Version 1 stored a plain list, which is
    /// read as "all jvm" by [`Directives::load`].
    #[serde(default)]
    workloads: serde_json::Value,
}

const VERSION: u32 = 2;

/// The switchboard, kept in memory and mirrored to one file.
///
/// The file is the authority, not the memory copy: several replicas share one
/// data directory and each serves some of the agents' polls, so a switch thrown
/// on one replica has to become visible to the others without a restart. A
/// cached copy that only its writer updates makes two replicas answer the same
/// question differently, which is exactly how a heap reader gets switched on and
/// then silently stops a few seconds later.
pub struct Directives {
    path: PathBuf,
    workloads: RwLock<BTreeMap<String, String>>,
    /// Size and modification time of the file the cache was built from.
    stamp: RwLock<Option<(u64, Option<std::time::SystemTime>)>>,
}

impl Directives {
    /// Load whatever the last server wrote. A missing or unreadable file is an
    /// empty set, not an error: refusing to start because a preference file is
    /// corrupt would trade a nuisance for an outage.
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("profiling-directives.json");
        let workloads = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .and_then(read_workloads)
            .unwrap_or_default();
        let stamp = fs::metadata(&path)
            .ok()
            .map(|meta| (meta.len(), meta.modified().ok()));
        let directives = Directives {
            path,
            workloads: RwLock::new(workloads),
            stamp: RwLock::new(stamp),
        };
        // Rewrite the file so a dropped `jvm`/`alloc` entry does not come back
        // on the next start, and so the UI never lists a switch nobody can
        // honour. An unwritable file is not fatal: the in-memory answer is right.
        directives.save();
        directives
    }

    /// Re-read the file if another replica has written it since the last look.
    ///
    /// One `stat` per call: the set is tiny, the file changes rarely, and the
    /// alternative (a poll interval, or an instance-to-instance call) is either
    /// slower to converge or more machinery than this needs.
    fn refresh(&self) {
        let Ok(meta) = fs::metadata(&self.path) else {
            return;
        };
        let stamp = (meta.len(), meta.modified().ok());
        {
            let seen = self.stamp.read();
            if *seen == Some(stamp) {
                return;
            }
        }
        let Ok(bytes) = fs::read(&self.path) else {
            return;
        };
        let Ok(stored) = serde_json::from_slice::<Stored>(&bytes) else {
            return;
        };
        let Some(parsed) = read_workloads(stored) else {
            return;
        };
        {
            let mut guard = self.workloads.write();
            *guard = parsed;
        }
        *self.stamp.write() = Some(stamp);
    }

    /// Every switched-on workload with its kind.
    pub fn list(&self) -> Vec<(String, String)> {
        self.refresh();
        self.workloads
            .read()
            .iter()
            .map(|(name, kind)| (name.clone(), kind.clone()))
            .collect()
    }

    /// The workloads switched on for one kind.
    #[allow(dead_code)]
    pub fn list_kind(&self, kind: &str) -> Vec<String> {
        self.refresh();
        self.workloads
            .read()
            .iter()
            .filter(|(_, value)| value.as_str() == kind)
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// Whether this workload is switched on for `kind`.
    #[allow(dead_code)]
    pub fn enabled(&self, workload: &str, kind: &str) -> bool {
        self.refresh();
        self.workloads
            .read()
            .get(workload)
            .is_some_and(|value| value == kind)
    }

    /// Switch one workload on (for `kind`) or off, returning the resulting map.
    ///
    /// The file is rewritten in full each time: the set is tiny, and a
    /// write-then-rename keeps a crash from leaving half a JSON document that
    /// the next start would silently discard.
    pub fn set(
        &self,
        workload: &str,
        kind: &str,
        enabled: bool,
    ) -> std::io::Result<Vec<(String, String)>> {
        let snapshot = {
            let mut guard = self.workloads.write();
            if enabled {
                guard.insert(workload.to_string(), kind.to_string());
            } else {
                guard.remove(workload);
            }
            guard
                .iter()
                .map(|(name, kind)| (name.clone(), kind.clone()))
                .collect::<Vec<_>>()
        };
        let mut map = serde_json::Map::new();
        for (name, kind) in &snapshot {
            map.insert(name.clone(), serde_json::Value::String(kind.clone()));
        }
        let stored = Stored {
            version: VERSION,
            workloads: serde_json::Value::Object(map),
        };
        let bytes = serde_json::to_vec_pretty(&stored)?;
        let tmp = self.path.with_extension("json.tmp");
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        // Record the stamp this write produced, so `refresh` does not need to
        // reload a file this process just wrote.
        *self.stamp.write() = fs::metadata(&self.path)
            .ok()
            .map(|meta| (meta.len(), meta.modified().ok()));
        Ok(snapshot)
    }

    /// Write the current set back, used after [`Directives::load`] dropped an
    /// entry this build cannot serve. Failures are logged by the caller at most;
    /// the in-memory answer is already correct.
    fn save(&self) {
        let snapshot = self.list();
        let mut map = serde_json::Map::new();
        for (name, kind) in &snapshot {
            map.insert(name.clone(), serde_json::Value::String(kind.clone()));
        }
        let stored = Stored {
            version: VERSION,
            workloads: serde_json::Value::Object(map),
        };
        let write = || -> std::io::Result<()> {
            let bytes = serde_json::to_vec_pretty(&stored)?;
            let tmp = self.path.with_extension("json.tmp");
            if let Some(parent) = self.path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = fs::File::create(&tmp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            fs::rename(&tmp, &self.path)?;
            Ok(())
        };
        if let Err(error) = write() {
            tracing::warn!(%error, "could not rewrite the profiling directives after dropping an unsupported kind");
        }
    }
}

/// Turn a decoded file into the map, dropping anything this build cannot serve.
///
/// `None` means the document is from a version this build does not understand;
/// the caller then keeps whatever it already had rather than clearing the
/// switches because of a file it cannot read.
fn read_workloads(stored: Stored) -> Option<BTreeMap<String, String>> {
    if stored.version != 1 && stored.version != VERSION {
        return None;
    }
    Some(match stored.workloads {
        // Version 1 was a list of JVM workloads. That reader is gone, so the
        // list is dropped rather than migrated to a kind it never named.
        serde_json::Value::Array(_) => BTreeMap::new(),
        // Version 2: name -> kind.
        serde_json::Value::Object(map) => map
            .into_iter()
            .filter_map(|(name, kind)| {
                // Only the Go heap reader exists now; anything else in the
                // file was written by an older build and is dropped rather
                // than reported as a switch with no reader.
                kind.as_str()
                    .filter(|kind| *kind == KIND_GO_HEAP)
                    .map(|kind| (name, kind.to_string()))
            })
            .collect(),
        _ => BTreeMap::new(),
    })
}

/// What the API returns and the agent parses.
#[derive(Debug, Serialize)]
#[allow(dead_code)]
pub struct Payload<'a> {
    /// JVM workloads, kept as a flat list for the first version of the agent.
    pub workloads: Vec<String>,
    /// Native-memory workloads (bpftime injection).
    pub alloc_workloads: Vec<String>,
    /// Every entry with its kind.
    pub directives: Vec<Entry<'a>>,
}

#[derive(Debug, Serialize)]
#[allow(dead_code)]
pub struct Entry<'a> {
    pub workload: &'a str,
    pub kind: &'a str,
}
