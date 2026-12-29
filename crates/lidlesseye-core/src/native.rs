//! Native Parquet storage: bounded DuckDB staging + an atomic manifest.
//!
//! Every ingest commits its rows to a small Parquet file (or a small set of
//! files), records that file in `manifest.json`, and drops the staged rows.
//! Readers only ever name files from the manifest. There is no persistent hot
//! table, no ingest log and no converter.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use duckdb::Connection;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::parquet;
use crate::store::{S3Config, StorageMode};

const MANIFEST_VERSION: u32 = 1;
/// Default byte budget for the local copy of S3 Parquet files. Hot files
/// written by this process stay on local disk until the LRU evicts them.
const S3_CACHE_BYTES: u64 = 512 * 1024 * 1024;
/// Evicted cache files remain readable for this long so an in-flight query
/// that already resolved the local path does not lose its input.
const CACHE_EVICT_GRACE: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FileEntry {
    pub id: u64,
    /// Full S3 URI, or a path relative to the store root.
    pub path: String,
    /// Inclusive minimum/maximum event time; `u64::MAX` means unbounded.
    pub min_ns: u64,
    pub max_ns: u64,
    /// Inclusive id range for dictionary files (0..u64::MAX otherwise).
    pub min_id: u64,
    pub max_id: u64,
    pub rows: u64,
    pub bytes: u64,
    /// Aggregate metadata for a `batches` file, so stats and prune arithmetic
    /// stay O(files) without rescanning Parquet.
    #[serde(default)]
    pub batch_count: u64,
    #[serde(default)]
    pub total_value: u64,
    #[serde(default)]
    pub logical_bytes: u64,
}

struct CompactionPending {
    table: &'static str,
    removed_ids: Vec<u64>,
    group_bytes: u64,
    new_entry: FileEntry,
}

struct CompactionStat {
    removed: usize,
    group_bytes: u64,
    new_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Catalog {
    version: u32,
    next_file: u64,
    next_frame: u32,
    next_stack: u64,
    next_batch: u64,
    tables: BTreeMap<String, Vec<FileEntry>>,
}

impl Default for Catalog {
    fn default() -> Self {
        Catalog {
            version: MANIFEST_VERSION,
            next_file: 1,
            next_frame: 0,
            next_stack: 0,
            next_batch: 0,
            tables: BTreeMap::new(),
        }
    }
}

impl Catalog {
    fn save(&self, path: &Path) -> Result<()> {
        let started = Instant::now();
        // The manifest is rewritten on every commit. Pretty printing roughly
        // doubles its size and makes both the write and every concurrent read
        // pay for whitespace that no one consumes.
        let bytes = serde_json::to_vec(self)
            .map_err(|err| Error::Db(format!("encoding the storage manifest: {err}")))?;
        let json_bytes = bytes.len();
        let files: usize = self.tables.values().map(Vec::len).sum();
        let file_bytes: u64 = self
            .tables
            .values()
            .flatten()
            .map(|entry| entry.bytes)
            .sum();
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)?;
        // `rename` replaces the destination atomically on both Unix and Windows.
        std::fs::rename(&tmp, path)?;
        tracing::debug!(
            stage = "manifest_save",
            path = %path.display(),
            tables = self.tables.len(),
            files,
            file_bytes,
            json_bytes,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "wrote storage manifest"
        );
        Ok(())
    }
}

struct CacheState {
    /// Least-recently-used files at the front.
    entries: VecDeque<(PathBuf, u64)>,
    bytes: u64,
    /// Files removed from the LRU and awaiting their deletion grace period.
    evicted: Vec<(PathBuf, Instant)>,
}

/// A bounded local mirror of S3 Parquet objects.
///
/// Objects are mirrored when this process writes or compacts them, so recent
/// data is served from local disk while older objects are read from S3. The
/// mirror uses LRU eviction; actual deletion is deferred because a concurrent
/// DuckDB query may already hold the local path.
struct LocalCache {
    dir: PathBuf,
    limit: u64,
    state: Mutex<CacheState>,
}

impl LocalCache {
    fn new(dir: PathBuf, limit: u64) -> Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(LocalCache {
            dir,
            limit,
            state: Mutex::new(CacheState {
                entries: VecDeque::new(),
                bytes: 0,
                evicted: Vec::new(),
            }),
        })
    }

    fn path_for(&self, remote: &str, base: &str) -> Option<PathBuf> {
        let prefix = format!("{}/", base.trim_end_matches('/'));
        let relative = remote.strip_prefix(&prefix)?;
        let path = Path::new(relative);
        if !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
        {
            return None;
        }
        Some(self.dir.join(path))
    }

    /// Return the cached local path, marking it most-recently-used.
    fn touch(&self, remote: &str, base: &str) -> Option<PathBuf> {
        let local = self.path_for(remote, base)?;
        if !local.exists() {
            return None;
        }
        let len = std::fs::metadata(&local)
            .map(|meta| meta.len())
            .unwrap_or(0);
        let mut state = self.state.lock();
        if let Some(index) = state.entries.iter().position(|(path, _)| path == &local) {
            if let Some((path, old_len)) = state.entries.remove(index) {
                state.bytes = state.bytes.saturating_sub(old_len);
                state.entries.push_back((path, len));
                state.bytes = state.bytes.saturating_add(len);
            }
        } else {
            state.entries.retain(|(path, _)| path != &local);
            state.entries.push_back((local.clone(), len));
            state.bytes = state.bytes.saturating_add(len);
        }
        self.evict(&mut state);
        Some(local)
    }

    fn evict(&self, state: &mut CacheState) {
        while state.bytes > self.limit {
            let Some((path, old_len)) = state.entries.pop_front() else {
                break;
            };
            state.bytes = state.bytes.saturating_sub(old_len);
            state.evicted.push((path, Instant::now()));
        }
    }

    /// Move a freshly uploaded Parquet file into the cache, then evict the
    /// least-recently-used entries until the budget is met.
    fn store(&self, remote: &str, base: &str, tmp: &Path) -> bool {
        let Some(local) = self.path_for(remote, base) else {
            return false;
        };
        if let Some(parent) = local.parent()
            && std::fs::create_dir_all(parent).is_err()
        {
            return false;
        }
        let _ = std::fs::remove_file(&local);
        if std::fs::rename(tmp, &local).is_err() && std::fs::copy(tmp, &local).is_err() {
            return false;
        }
        let _ = std::fs::remove_file(tmp);
        let len = std::fs::metadata(&local)
            .map(|meta| meta.len())
            .unwrap_or(0);
        let mut state = self.state.lock();
        if let Some(index) = state.entries.iter().position(|(path, _)| path == &local)
            && let Some((_, old_len)) = state.entries.remove(index)
        {
            state.bytes = state.bytes.saturating_sub(old_len);
        }
        state.entries.push_back((local.clone(), len));
        state.bytes = state.bytes.saturating_add(len);
        self.evict(&mut state);
        true
    }

    /// Drop a cached mirror when its manifest entry is retired.
    fn remove(&self, remote: &str, base: &str) {
        let Some(local) = self.path_for(remote, base) else {
            return;
        };
        let mut state = self.state.lock();
        if let Some(index) = state.entries.iter().position(|(path, _)| path == &local)
            && let Some((path, len)) = state.entries.remove(index)
        {
            state.bytes = state.bytes.saturating_sub(len);
            state.evicted.push((path, Instant::now()));
        }
    }

    fn purge(&self) -> usize {
        let mut state = self.state.lock();
        let evicted = std::mem::take(&mut state.evicted);
        let mut keep = Vec::new();
        let mut removed = 0;
        for (path, since) in evicted {
            if since.elapsed() < CACHE_EVICT_GRACE {
                keep.push((path, since));
                continue;
            }
            if state.entries.iter().any(|(entry, _)| entry == &path) {
                continue;
            }
            if std::fs::remove_file(&path).is_ok() || !path.exists() {
                removed += 1;
            } else {
                keep.push((path, since));
            }
        }
        state.evicted = keep;
        removed
    }

    fn clear(&self) {
        let mut state = self.state.lock();
        state.entries.clear();
        state.bytes = 0;
        state.evicted.clear();
        let _ = std::fs::remove_dir_all(&self.dir);
        let _ = std::fs::create_dir_all(&self.dir);
    }
}

/// Legacy parquet files were laid out under `hour=<unix hour>` and the old
/// catalog gave dictionary tables an unbounded time range. Recover the hour
/// from the path so retention can expire those files and time-scoped queries
/// do not mount every legacy dictionary file.
fn legacy_hour_bounds(path: &str) -> Option<(u64, u64)> {
    const HOUR_NS: u64 = 3600 * 1_000_000_000;
    let hour = path
        .split(['/', '\\'])
        .find_map(|part| part.strip_prefix("hour="))?
        .parse::<u64>()
        .ok()?;
    let start = hour.checked_mul(HOUR_NS)?;
    let end = start.checked_add(HOUR_NS)?;
    Some((start, end - 1))
}

fn normalize_legacy_dictionary_bounds(catalog: &mut Catalog) -> bool {
    let mut changed = false;
    for table in ["stacks", "stack_frames"] {
        if let Some(entries) = catalog.tables.get_mut(table) {
            for entry in entries {
                if entry.min_ns == 0
                    && entry.max_ns == u64::MAX
                    && let Some((min_ns, max_ns)) = legacy_hour_bounds(&entry.path)
                {
                    entry.min_ns = min_ns;
                    entry.max_ns = max_ns;
                    changed = true;
                }
            }
        }
    }
    changed
}

/// Repair a manifest that a previous crashed or competing process left with
/// duplicate entries. Each file id maps to one path, so two entries naming the
/// same path cannot both describe the file on disk. Prefer the entry whose
/// recorded byte size matches the local file (that is the content actually
/// present), then the one with the newer time range.
fn sanitize_catalog(catalog: &mut Catalog, root: &Path, mode: StorageMode) -> bool {
    let mut changed = false;
    let mut max_id = 0u64;
    for entries in catalog.tables.values_mut() {
        let before = entries.len();
        entries.retain(|entry| entry.path.starts_with("s3://") || root.join(&entry.path).exists());
        if entries.len() != before {
            changed = true;
        }
        let mut kept: Vec<FileEntry> = Vec::with_capacity(entries.len());
        for entry in entries.drain(..) {
            if let Some(existing) = kept
                .iter_mut()
                .find(|existing| existing.id == entry.id || existing.path == entry.path)
            {
                let local_old = std::fs::metadata(root.join(&existing.path))
                    .map(|meta| meta.len() == existing.bytes)
                    .unwrap_or(false);
                let local_new = std::fs::metadata(root.join(&entry.path))
                    .map(|meta| meta.len() == entry.bytes)
                    .unwrap_or(false);
                let replace = if mode == StorageMode::S3 {
                    entry.max_ns >= existing.max_ns
                } else if local_new != local_old {
                    local_new
                } else {
                    entry.max_ns >= existing.max_ns
                };
                if replace {
                    *existing = entry;
                }
                changed = true;
            } else {
                kept.push(entry);
            }
        }
        for entry in &kept {
            max_id = max_id.max(entry.id);
        }
        *entries = kept;
    }
    if catalog.next_file <= max_id {
        catalog.next_file = max_id.saturating_add(1);
        changed = true;
    }
    changed
}

pub(crate) struct NativeState {
    root: PathBuf,
    manifest: PathBuf,
    parquet_dir: PathBuf,
    mode: StorageMode,
    s3_base: String,
    catalog: Mutex<Catalog>,
    /// Serializes read-modify-publish of the catalog. A DuckDB connection can
    /// finish two appends concurrently; without this both would clone the same
    /// catalog and the later manifest write would silently drop the first
    /// batch's files.
    publish_lock: Mutex<()>,
    /// Local files retired from the manifest, kept briefly so a query that
    /// already named them can still open them, then unlinked by the next prune.
    retired: Mutex<Vec<(PathBuf, std::time::Instant)>>,
    /// S3 objects retired from the manifest. There is no local grace path for
    /// them; they are deleted directly once the manifest has moved past them.
    retired_s3: Mutex<Vec<(String, std::time::Instant)>>,
    /// Credentials/endpoint for the cleanup client. DuckDB performs the data
    /// reads and writes; this is only used for DELETE/ListObjectsV2.
    s3: Option<S3Config>,
    /// Set when the last S3 manifest read failed for a reason other than
    /// "object absent". Writers must not publish over a catalogue they could
    /// not read; reads/other operations may still use the local snapshot.
    remote_manifest_blocked: AtomicBool,
    /// Bounded local mirror for S3 Parquet data files.
    cache: Option<LocalCache>,
}

impl NativeState {
    pub fn open(
        root: &Path,
        parquet_dir: PathBuf,
        mode: StorageMode,
        s3_base: String,
        s3: Option<S3Config>,
    ) -> Result<Self> {
        std::fs::create_dir_all(&parquet_dir)?;
        for def in parquet::TABLES {
            std::fs::create_dir_all(parquet_dir.join(def.name))?;
        }
        let manifest = root.join("manifest.json");
        let mut catalog = if manifest.exists() {
            let bytes = std::fs::read(&manifest)?;
            serde_json::from_slice::<Catalog>(&bytes)
                .map_err(|err| Error::Db(format!("reading {}: {err}", manifest.display())))?
        } else {
            Catalog::default()
        };
        if catalog.version != MANIFEST_VERSION {
            return Err(Error::Db(format!(
                "unsupported storage manifest version {} in {}",
                catalog.version,
                manifest.display()
            )));
        }
        // Drop entries whose files disappeared. Unlike the old directory walk
        // this never mounts or lists a whole archive: the manifest is the index.
        // Also repair duplicate ids/paths left by an interrupted writer before
        // the next allocation can collide with an existing parquet file.
        if catalog.next_file == 0 {
            catalog.next_file = 1;
        }
        sanitize_catalog(&mut catalog, root, mode);
        normalize_legacy_dictionary_bounds(&mut catalog);
        catalog.save(&manifest)?;
        let cache = if mode == StorageMode::S3 {
            let dir = root.join("cache").join("s3");
            // The mirror is disposable: a restart may rebuild it from S3.
            let _ = std::fs::remove_dir_all(&dir);
            Some(LocalCache::new(dir, S3_CACHE_BYTES)?)
        } else {
            None
        };
        Ok(NativeState {
            root: root.to_path_buf(),
            manifest,
            parquet_dir,
            mode,
            s3_base,
            catalog: Mutex::new(catalog),
            publish_lock: Mutex::new(()),
            retired: Mutex::new(Vec::new()),
            retired_s3: Mutex::new(Vec::new()),
            s3,
            remote_manifest_blocked: AtomicBool::new(false),
            cache,
        })
    }

    /// First-open import for files exported by the legacy DuckDB migration.
    /// The manifest is the only index after this point; this scan runs once
    /// when no manifest exists yet and adopts those Parquet files.
    pub(crate) fn import_existing_parquet(&self, conn: &Connection) -> Result<()> {
        if self.mode == StorageMode::S3 {
            return Ok(());
        }
        let mut catalog = self.catalog.lock().clone();
        let mut changed = false;
        for def in parquet::TABLES {
            let table = def.name;
            let dir = self.parquet_dir.join(table);
            let mut files = Vec::new();
            collect_parquet_files(&dir, &mut files)?;
            files.sort();
            for path in files {
                let relative = path
                    .strip_prefix(&self.root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                if catalog
                    .tables
                    .values()
                    .flatten()
                    .any(|entry| entry.path == relative)
                {
                    continue;
                }
                let literal = path
                    .to_string_lossy()
                    .replace('\\', "/")
                    .replace('\'', "''");
                let time = match table {
                    "batches" | "samples" => Some("start_ns"),
                    "net_nodes" | "net_edges" => Some("bucket_ns"),
                    _ => None,
                };
                let id = match table {
                    "frames" => Some("frame_id"),
                    "stacks" | "stack_frames" => Some("stack_id"),
                    _ => None,
                };
                let select_time = time
                    .map(|c| format!("COALESCE(MIN({c}), 0), COALESCE(MAX({c}), 0)"))
                    .unwrap_or_else(|| "0, 0".to_string());
                let select_id_batch = if table == "batches" {
                    "COALESCE(MAX(batch_id), 0)".to_string()
                } else {
                    "0".to_string()
                };
                let select_id = id
                    .map(|c| format!("COALESCE(MIN({c}), 0), COALESCE(MAX({c}), 0)"))
                    .unwrap_or_else(|| "0, 0".to_string());
                let select_agg = if table == "batches" {
                    ", CAST(COALESCE(SUM(total_value), 0) AS BIGINT), CAST(COALESCE(SUM(bytes), 0) AS BIGINT)"
                } else {
                    ", 0, 0"
                };
                let sql = format!(
                    "SELECT COUNT(*), {select_time}, {select_id}, {select_id_batch}{select_agg} \
                     FROM read_parquet('{literal}')"
                );
                let meta = conn
                    .query_row(&sql, [], |row| {
                        Ok((
                            row.get::<_, i64>(0)? as u64,
                            row.get::<_, i64>(1)? as u64,
                            row.get::<_, i64>(2)? as u64,
                            row.get::<_, i64>(3)? as u64,
                            row.get::<_, i64>(4)? as u64,
                            row.get::<_, i64>(5)? as u64,
                            row.get::<_, i64>(6)? as u64,
                            row.get::<_, i64>(7)? as u64,
                        ))
                    })
                    .map_err(|err| {
                        Error::Db(format!("indexing legacy Parquet {}: {err}", relative))
                    })?;
                let (rows, min_time, max_time, min_id, max_id, max_batch, total_value, logical) =
                    meta;
                if table == "frames" {
                    catalog.next_frame = catalog
                        .next_frame
                        .max((max_id.min(u32::MAX as u64)) as u32 + 1);
                }
                if table == "stacks" || table == "stack_frames" {
                    catalog.next_stack = catalog.next_stack.max(max_id + 1);
                }
                if table == "batches" {
                    catalog.next_batch = catalog.next_batch.max(max_batch + 1);
                }
                let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let (min_ns, max_ns) = if table == "batches" {
                    let end: i64 = conn
                        .query_row(
                            &format!(
                                "SELECT COALESCE(MAX(end_ns), 0) FROM read_parquet('{literal}')"
                            ),
                            [],
                            |row| row.get(0),
                        )
                        .unwrap_or(0);
                    (min_time, end.max(0) as u64)
                } else if time.is_some() {
                    (min_time, max_time)
                } else if matches!(table, "stacks" | "stack_frames") {
                    legacy_hour_bounds(&relative).unwrap_or((0, u64::MAX))
                } else {
                    (0, u64::MAX)
                };
                catalog
                    .tables
                    .entry(table.to_string())
                    .or_default()
                    .push(FileEntry {
                        id: catalog.next_file,
                        path: relative,
                        min_ns,
                        max_ns,
                        min_id,
                        max_id,
                        rows,
                        bytes,
                        batch_count: if table == "batches" { rows } else { 0 },
                        total_value,
                        logical_bytes: logical,
                    });
                catalog.next_file += 1;
                changed = true;
            }
        }
        if changed {
            self.publish(&catalog, None)?;
        }
        Ok(())
    }

    pub fn ids(&self) -> (u32, u64, u64) {
        let catalog = self.catalog.lock();
        (catalog.next_frame, catalog.next_stack, catalog.next_batch)
    }

    fn resolve(&self, path: &str) -> String {
        if path.starts_with("s3://") {
            if let Some(cache) = &self.cache
                && let Some(local) = cache.touch(path, &self.s3_base)
            {
                return local.to_string_lossy().replace('\\', "/");
            }
            return path.to_string();
        }
        let p = self.root.join(path);
        p.to_string_lossy().replace('\\', "/")
    }

    /// Mirror a freshly uploaded S3 file locally, or discard the temporary
    /// upload copy when the store is not using the S3 cache.
    pub fn cache_uploaded(&self, remote: &str, tmp: &Path) {
        if let Some(cache) = &self.cache
            && cache.store(remote, &self.s3_base, tmp)
        {
            return;
        }
        let _ = std::fs::remove_file(tmp);
    }

    /// SQL relation naming only files whose time range can overlap the window.
    /// Dictionary tables use their id range instead; callers that know the ids
    /// they need should use [`NativeState::span_ids`].
    pub fn span(&self, table: &str, from_ns: u64, until_ns: u64) -> String {
        // Only copy the paths while the catalog lock is held. Resolving a path
        // can touch the local S3 cache (and wait on its mutex), and on a busy
        // tenant the manifest can be large; the writer must not block on that
        // work while publishing the next commit.
        let raw_paths: Vec<String> = {
            let catalog = self.catalog.lock();
            let Some(entries) = catalog.tables.get(table) else {
                return format!("empty_{table}");
            };
            let is_dictionary = matches!(table, "frames" | "stacks" | "stack_frames");
            entries
                .iter()
                .filter(|entry| {
                    if is_dictionary {
                        // Dictionary files carry the time window of the samples that
                        // reference them, so the same overlap rule applies. Frames
                        // are global and are always mounted; load_frames narrows
                        // them further by id.
                        table == "frames" || entry.max_ns >= from_ns && entry.min_ns < until_ns
                    } else {
                        entry.max_ns >= from_ns && entry.min_ns < until_ns
                    }
                })
                .map(|entry| entry.path.clone())
                .collect()
        };
        let selected = raw_paths.len();
        let mut paths: Vec<String> = raw_paths.iter().map(|path| self.resolve(path)).collect();
        paths.sort();
        paths.dedup();
        tracing::debug!(
            stage = "span",
            table,
            entries = selected,
            mounted = paths.len(),
            "selected parquet files for query span"
        );
        parquet_relation(table, &paths)
    }

    /// Split a time-overlapping table into bounded chunks of files.
    ///
    /// A single wide window can hold millions of sample rows; running its
    /// group-by and dictionary join in one DuckDB statement builds a hash
    /// table larger than the pod's DuckDB memory limit. Chunks limit each
    /// statement to roughly `max_rows` source rows while preserving every
    /// overlapping file exactly once. Each entry returns the relation and
    /// the exclusive time bounds for narrowing dictionary files.
    pub fn span_chunks(
        &self,
        table: &str,
        from_ns: u64,
        until_ns: u64,
        max_rows: u64,
    ) -> Vec<(String, u64, u64)> {
        let started = Instant::now();
        let mut selected: Vec<FileEntry> = {
            let catalog = self.catalog.lock();
            let Some(entries) = catalog.tables.get(table) else {
                return Vec::new();
            };
            entries
                .iter()
                .filter(|entry| entry.max_ns >= from_ns && entry.min_ns < until_ns)
                .cloned()
                .collect()
        };
        selected.sort_by(|a, b| a.min_ns.cmp(&b.min_ns).then_with(|| a.path.cmp(&b.path)));
        let selected_files = selected.len();
        let selected_rows: u64 = selected.iter().map(|entry| entry.rows).sum();
        let mut out = Vec::new();
        let mut paths: Vec<String> = Vec::new();
        let mut rows = 0u64;
        let mut chunk_min = u64::MAX;
        let mut chunk_max = 0u64;
        let flush = |out: &mut Vec<(String, u64, u64)>,
                     paths: &mut Vec<String>,
                     chunk_min: &mut u64,
                     chunk_max: &mut u64,
                     rows: &mut u64| {
            if paths.is_empty() {
                return;
            }
            let start = (*chunk_min).max(from_ns);
            let end = chunk_max
                .saturating_add(1)
                .min(until_ns)
                .max(start.saturating_add(1));
            out.push((parquet_relation(table, paths), start, end));
            paths.clear();
            *chunk_min = u64::MAX;
            *chunk_max = 0;
            *rows = 0;
        };
        for entry in selected {
            if !paths.is_empty() && max_rows > 0 && rows.saturating_add(entry.rows) > max_rows {
                flush(
                    &mut out,
                    &mut paths,
                    &mut chunk_min,
                    &mut chunk_max,
                    &mut rows,
                );
            }
            paths.push(self.resolve(&entry.path));
            chunk_min = chunk_min.min(entry.min_ns);
            chunk_max = chunk_max.max(entry.max_ns);
            rows = rows.saturating_add(entry.rows);
        }
        flush(
            &mut out,
            &mut paths,
            &mut chunk_min,
            &mut chunk_max,
            &mut rows,
        );
        tracing::debug!(
            stage = "span_chunks",
            table,
            files = selected_files,
            rows = selected_rows,
            chunks = out.len(),
            elapsed_ms = started.elapsed().as_millis() as u64,
            "split parquet span into chunks"
        );
        out
    }

    /// A relation for dictionary files that can contain any of `ids`.
    pub fn span_ids(&self, table: &str, ids: &[u64]) -> String {
        let (Some(min), Some(max)) = (ids.iter().copied().min(), ids.iter().copied().max()) else {
            return format!("empty_{table}");
        };
        let catalog = self.catalog.lock();
        let Some(entries) = catalog.tables.get(table) else {
            return format!("empty_{table}");
        };
        let paths: Vec<String> = entries
            .iter()
            .filter(|entry| entry.max_id >= min && entry.min_id <= max)
            .map(|entry| self.resolve(&entry.path))
            .collect();
        parquet_relation(table, &paths)
    }

    pub fn span_all(&self, table: &str) -> String {
        let catalog = self.catalog.lock();
        let Some(entries) = catalog.tables.get(table) else {
            return format!("empty_{table}");
        };
        let paths: Vec<String> = entries
            .iter()
            .map(|entry| self.resolve(&entry.path))
            .collect();
        parquet_relation(table, &paths)
    }

    #[cfg(test)]
    pub fn window_file_count(&self, table: &str, from_ns: u64, until_ns: u64) -> usize {
        let catalog = self.catalog.lock();
        let Some(entries) = catalog.tables.get(table) else {
            return 0;
        };
        entries
            .iter()
            .filter(|entry| {
                table == "frames" || (entry.max_ns >= from_ns && entry.min_ns < until_ns)
            })
            .count()
    }

    pub fn alloc_file_id(&self) -> u64 {
        let mut catalog = self.catalog.lock();
        let id = catalog.next_file;
        catalog.next_file = catalog.next_file.saturating_add(1);
        id
    }

    /// Destination for a new file, plus whether it is remote.
    pub fn target_path(&self, table: &str, id: u64) -> (String, PathBuf) {
        let name = format!("{table}/{id:020}.parquet");
        match self.mode {
            StorageMode::S3 => {
                let base = self.s3_base.trim_end_matches('/');
                (
                    format!("{base}/{name}"),
                    self.parquet_dir.join(format!(".upload-{id}.parquet")),
                )
            }
            _ => (
                format!("parquet/{name}"),
                self.parquet_dir.join(format!(".write-{id}.parquet")),
            ),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn resolve_path(&self, path: &str) -> String {
        self.resolve(path)
    }

    pub fn commit(&self, table: &str, entry: FileEntry) -> Result<()> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        catalog
            .tables
            .entry(table.to_string())
            .or_default()
            .push(entry);
        self.publish(&catalog, None)
    }

    /// Publish a batch atomically.
    ///
    /// In S3 mode the manifest is written to the bucket *before* the local
    /// copy. A crash after the remote publish is recovered on the next open;
    /// a failed remote publish leaves the local manifest untouched, so the
    /// Parquet files are orphaned and never visible to a query.
    pub fn commit_batch_on(
        &self,
        conn: Option<&Connection>,
        entries: Vec<(&'static str, FileEntry)>,
        next_frame: u32,
        next_stack: u64,
        next_batch: u64,
    ) -> Result<()> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        catalog.next_frame = next_frame;
        catalog.next_stack = next_stack;
        catalog.next_batch = next_batch;
        for (table, entry) in entries {
            catalog
                .tables
                .entry(table.to_string())
                .or_default()
                .push(entry);
        }
        self.publish(&catalog, conn)
    }

    /// Apply every compaction group from one pass in a single manifest write.
    ///
    /// Compaction used to rewrite the whole manifest once per merged group. On
    /// a large archive that serialisation dominates both the pass and every
    /// concurrent ingest commit, because it holds `publish_lock` each time.
    ///
    /// Groups whose source files disappeared while we were merging (prune or
    /// another compactor won the race) are dropped instead of publishing rows
    /// twice; their freshly written file is removed again.
    fn publish_compaction(
        &self,
        conn: Option<&Connection>,
        pending: Vec<CompactionPending>,
    ) -> Result<Vec<CompactionStat>> {
        let started = Instant::now();
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        let pending_groups = pending.len();
        let mut stats = Vec::new();
        let mut removed_entries = Vec::new();
        let mut new_entries = Vec::new();
        for write in pending {
            let ids: HashSet<u64> = write.removed_ids.iter().copied().collect();
            let mut removed = Vec::new();
            let Some(entries) = catalog.tables.get_mut(write.table) else {
                self.discard_new_file(&write.new_entry);
                continue;
            };
            let matched = entries
                .iter()
                .filter(|entry| ids.contains(&entry.id))
                .count();
            if matched != ids.len() || matched == 0 {
                self.discard_new_file(&write.new_entry);
                continue;
            }
            entries.retain(|entry| {
                if ids.contains(&entry.id) {
                    removed.push(entry.clone());
                    false
                } else {
                    true
                }
            });
            entries.push(write.new_entry.clone());
            stats.push(CompactionStat {
                removed: removed.len(),
                group_bytes: write.group_bytes,
                new_bytes: write.new_entry.bytes,
            });
            removed_entries.extend(removed);
            new_entries.push(write.new_entry);
        }
        if stats.is_empty() {
            return Ok(stats);
        }
        if let Err(err) = self.publish(&catalog, conn) {
            for entry in &new_entries {
                self.discard_new_file(entry);
            }
            return Err(err);
        }
        for entry in &removed_entries {
            self.retire_entry(entry);
        }
        tracing::debug!(
            stage = "compact_publish",
            groups = pending_groups,
            published = stats.len(),
            removed = removed_entries.len(),
            new_files = new_entries.len(),
            elapsed_ms = started.elapsed().as_millis() as u64,
            "published compacted parquet files"
        );
        Ok(stats)
    }

    fn discard_new_file(&self, entry: &FileEntry) {
        if entry.path.starts_with("s3://") {
            if let Some(s3) = &self.s3 {
                let _ = crate::s3::delete_uri(s3, &entry.path);
            }
        } else {
            let _ = std::fs::remove_file(self.root.join(&entry.path));
        }
    }

    /// Persist a candidate catalog. Remote publish happens first.
    fn publish(&self, candidate: &Catalog, conn: Option<&Connection>) -> Result<()> {
        let started = Instant::now();
        let files: usize = candidate.tables.values().map(Vec::len).sum();
        let file_bytes: u64 = candidate
            .tables
            .values()
            .flatten()
            .map(|entry| entry.bytes)
            .sum();
        let mut upload_ms = 0u64;
        if self.mode == StorageMode::S3 {
            if self.remote_manifest_blocked.load(Ordering::Acquire) {
                return Err(Error::Db(
                    "the S3 storage manifest could not be read; refusing to overwrite it".into(),
                ));
            }
            let conn = conn.ok_or_else(|| {
                Error::Db("S3 manifest publication requires a DuckDB connection".into())
            })?;
            let upload_started = Instant::now();
            self.upload_manifest(conn, candidate)?;
            upload_ms = upload_started.elapsed().as_millis() as u64;
        }
        // Persist the local copy before swapping the in-memory catalog. Both
        // steps happen outside the catalog lock: readers hold it to resolve
        // query spans, and a full manifest rewrite must not stall them. The
        // caller holds `publish_lock`, so there is only one writer here.
        let save_started = Instant::now();
        if let Err(err) = candidate.save(&self.manifest) {
            if self.mode != StorageMode::S3 {
                return Err(err);
            }
            // The remote catalog already references these files. Reporting a
            // failed commit now can make the caller delete published objects.
            tracing::warn!(
                error = %err,
                path = %self.manifest.display(),
                "published remote manifest but could not refresh its local copy"
            );
        }
        let save_ms = save_started.elapsed().as_millis() as u64;
        let lock_started = Instant::now();
        let mut catalog = self.catalog.lock();
        *catalog = candidate.clone();
        let catalog_lock_ms = lock_started.elapsed().as_millis() as u64;
        tracing::debug!(
            stage = "manifest_publish",
            mode = ?self.mode,
            tables = candidate.tables.len(),
            files,
            file_bytes,
            upload_ms,
            save_ms,
            catalog_lock_ms,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "published storage manifest"
        );
        Ok(())
    }

    fn remote_manifest(&self) -> String {
        format!("{}/manifest.parquet", self.s3_base.trim_end_matches('/'))
    }

    fn upload_manifest(&self, conn: &Connection, catalog: &Catalog) -> Result<()> {
        let json = serde_json::to_string(catalog)
            .map_err(|err| Error::Db(format!("encoding the storage manifest: {err}")))?;
        let literal = json.replace('\'', "''");
        let remote = self.remote_manifest().replace('\'', "''");
        conn.execute_batch(&format!(
            "COPY (SELECT '{literal}' AS manifest) TO '{remote}' \
             (FORMAT PARQUET, COMPRESSION ZSTD)"
        ))
        .map_err(|err| Error::Db(format!("publishing the storage manifest to S3: {err}")))?;
        Ok(())
    }

    /// Re-read the manifest after another process published a new file set.
    /// Writers refresh their own catalog on every commit; a read-only replica
    /// (or a standby that just lost the lease) must poll the manifest, otherwise
    /// it keeps naming the files it saw when it opened.
    pub fn reload_manifest(&self, conn: Option<&Connection>) -> Result<()> {
        if self.mode == StorageMode::S3 {
            if let Some(conn) = conn {
                return self.load_remote_manifest(conn).map(|_| ());
            }
            return Ok(());
        }
        // Hold the publication lock across read, repair and assignment, so a
        // writer cannot publish a newer manifest between our read and save.
        let _publish = self.publish_lock.lock();
        let bytes = match std::fs::read(&self.manifest) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        let mut catalog: Catalog = serde_json::from_slice(&bytes)
            .map_err(|err| Error::Db(format!("reading {}: {err}", self.manifest.display())))?;
        if catalog.version != MANIFEST_VERSION {
            return Err(Error::Db(format!(
                "unsupported storage manifest version {} in {}",
                catalog.version,
                self.manifest.display()
            )));
        }
        let repaired = sanitize_catalog(&mut catalog, &self.root, self.mode);
        if normalize_legacy_dictionary_bounds(&mut catalog) || repaired {
            catalog.save(&self.manifest)?;
        }
        *self.catalog.lock() = catalog;
        Ok(())
    }

    /// Adopt the published manifest after an S3 restart.
    ///
    /// Returns whether a published manifest was actually found. An empty
    /// bucket is the normal first-start case; a read failure must not be
    /// mistaken for "no files exist", otherwise startup reconciliation could
    /// treat the whole live archive as orphaned.
    pub fn load_remote_manifest(&self, conn: &Connection) -> Result<bool> {
        if self.mode != StorageMode::S3 {
            return Ok(false);
        }
        // Hold the same publication lock as commit: otherwise a writer could
        // publish between our remote read and catalog assignment, and this
        // older snapshot would overwrite the newer one.
        let _publish = self.publish_lock.lock();
        let remote = self.remote_manifest().replace('\'', "''");
        let remote_catalog: Result<Catalog> = conn
            .query_row(
                &format!("SELECT manifest FROM read_parquet('{remote}')"),
                [],
                |row| row.get::<_, String>(0),
            )
            .map_err(|err| Error::Db(format!("reading the S3 storage manifest: {err}")))
            .and_then(|json| {
                serde_json::from_str::<Catalog>(&json)
                    .map_err(|err| Error::Db(format!("decoding the S3 storage manifest: {err}")))
            });
        match remote_catalog {
            Ok(mut catalog) if catalog.version == MANIFEST_VERSION => {
                self.remote_manifest_blocked.store(false, Ordering::Release);
                let repaired = sanitize_catalog(&mut catalog, &self.root, self.mode);
                if normalize_legacy_dictionary_bounds(&mut catalog) || repaired {
                    *self.catalog.lock() = catalog.clone();
                    self.publish(&catalog, Some(conn))?;
                } else {
                    *self.catalog.lock() = catalog;
                    self.catalog.lock().save(&self.manifest)?;
                }
                Ok(true)
            }
            Ok(catalog) => Err(Error::Db(format!(
                "unsupported remote manifest version {}",
                catalog.version
            ))),
            // A genuinely empty bucket is the first-publication case.
            Err(err) if is_missing_object_error(&err) => {
                tracing::debug!(error = %err, "no published S3 manifest to adopt yet");
                self.remote_manifest_blocked.store(false, Ordering::Release);
                Ok(false)
            }
            // The server can still start and serve a local snapshot, but it
            // must never overwrite a remote manifest it could not read. The
            // blocked flag makes every S3 publication fail until a later
            // successful reload on next start or replica refresh.
            Err(err) => {
                tracing::warn!(error = %err, "could not read the S3 storage manifest; S3 publication is blocked");
                self.remote_manifest_blocked.store(true, Ordering::Release);
                Ok(false)
            }
        }
    }

    /// Best-effort removal of S3 objects that the current manifest does not
    /// name. Called only after a remote manifest was successfully adopted, and
    /// only deletes objects older than `min_age` under table prefixes, so a
    /// concurrent upload that is still being published is safe.
    pub fn reconcile_remote(&self, min_age: std::time::Duration) -> Result<usize> {
        let Some(s3) = &self.s3 else {
            return Ok(0);
        };
        let _publish = self.publish_lock.lock();
        let mut live = HashSet::new();
        live.insert(self.remote_manifest());
        let catalog = self.catalog.lock();
        for entries in catalog.tables.values() {
            for entry in entries {
                if entry.path.starts_with("s3://") {
                    live.insert(entry.path.clone());
                }
            }
        }
        drop(catalog);
        let tables: Vec<&str> = parquet::TABLES.iter().map(|def| def.name).collect();
        crate::s3::reconcile_orphans(s3, &self.s3_base, &live, &tables, min_age)
    }

    pub fn commit_many_on(
        &self,
        conn: Option<&Connection>,
        entries: Vec<(&'static str, FileEntry)>,
    ) -> Result<()> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        for (table, entry) in entries {
            catalog
                .tables
                .entry(table.to_string())
                .or_default()
                .push(entry);
        }
        self.publish(&catalog, conn)
    }

    pub fn all_files(&self) -> Vec<(String, FileEntry)> {
        let catalog = self.catalog.lock();
        catalog
            .tables
            .iter()
            .flat_map(|(table, entries)| {
                entries
                    .iter()
                    .map(|entry| (table.clone(), entry.clone()))
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    /// Remove one file from the manifest. The local file is kept until
    /// [`NativeState::purge_retired`] so an in-flight query can still read it.
    pub fn remove_file(&self, table: &str, id: u64) -> Result<u64> {
        self.remove_file_on(None, table, id)
    }

    pub fn remove_file_on(&self, conn: Option<&Connection>, table: &str, id: u64) -> Result<u64> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        let removed = match catalog.tables.get_mut(table) {
            Some(entries) => entries
                .iter()
                .position(|entry| entry.id == id)
                .map(|pos| entries.remove(pos)),
            None => None,
        };
        let Some(entry) = removed else {
            return Ok(0);
        };
        self.publish(&catalog, conn)?;
        self.retire_entry(&entry);
        Ok(entry.bytes)
    }

    pub fn remove_where_on(
        &self,
        conn: Option<&Connection>,
        mut should: impl FnMut(&str, &FileEntry) -> bool,
    ) -> Result<Vec<(String, FileEntry)>> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        let mut removed = Vec::new();
        for (table, entries) in catalog.tables.iter_mut() {
            let mut kept = Vec::with_capacity(entries.len());
            for entry in entries.drain(..) {
                if should(table, &entry) {
                    removed.push((table.clone(), entry));
                } else {
                    kept.push(entry);
                }
            }
            *entries = kept;
        }
        if removed.is_empty() {
            return Ok(removed);
        }
        self.publish(&catalog, conn)?;
        for (_, entry) in &removed {
            self.retire_entry(entry);
        }
        Ok(removed)
    }

    fn retire_entry(&self, entry: &FileEntry) {
        if entry.path.starts_with("s3://") {
            if let Some(cache) = &self.cache {
                cache.remove(&entry.path, &self.s3_base);
            }
            self.retired_s3
                .lock()
                .push((entry.path.clone(), std::time::Instant::now()));
            return;
        }
        let path = std::path::PathBuf::from(self.resolve(&entry.path));
        self.retired.lock().push((path, std::time::Instant::now()));
    }

    /// Unlink retired local files and delete retired S3 objects once the query
    /// grace period has elapsed.
    pub fn purge_retired(&self, grace: std::time::Duration) -> usize {
        let mut purged = 0usize;
        if let Some(cache) = &self.cache {
            purged += cache.purge();
        }
        {
            let mut retired = self.retired.lock();
            let mut keep = Vec::with_capacity(retired.len());
            for (path, since) in retired.drain(..) {
                if since.elapsed() >= grace {
                    if std::fs::remove_file(&path).is_ok() {
                        purged += 1;
                    }
                } else {
                    keep.push((path, since));
                }
            }
            *retired = keep;
        }
        let Some(s3) = &self.s3 else {
            return purged;
        };
        let mut retired = self.retired_s3.lock();
        let mut keep = Vec::with_capacity(retired.len());
        for (uri, since) in retired.drain(..) {
            if since.elapsed() < grace {
                keep.push((uri, since));
                continue;
            }
            match crate::s3::delete_uri(s3, &uri) {
                Ok(()) => purged += 1,
                Err(err) => {
                    tracing::warn!(error = %err, uri = %uri, "S3 cleanup deferred");
                    // Keep a bounded retry list; reconciliation catches anything
                    // that falls off it at the next startup.
                    if keep.len() < 4096 {
                        keep.push((uri, since));
                    }
                }
            }
        }
        *retired = keep;
        purged
    }

    pub fn staged_bytes(&self) -> u64 {
        self.catalog
            .lock()
            .tables
            .values()
            .flatten()
            .filter(|entry| !entry.path.starts_with("s3://"))
            .map(|entry| entry.bytes)
            .sum()
    }

    /// Batch-level statistics straight from the manifest. Returns
    /// `(batch_count, total_value, logical_bytes, earliest_start, latest_end)`.
    pub fn batch_agg(&self) -> (usize, u64, u64, Option<u64>, Option<u64>) {
        let catalog = self.catalog.lock();
        let mut count = 0usize;
        let mut total = 0u64;
        let mut logical = 0u64;
        let mut earliest: Option<u64> = None;
        let mut latest: Option<u64> = None;
        if let Some(entries) = catalog.tables.get("batches") {
            for entry in entries {
                count += entry.batch_count as usize;
                total = total.saturating_add(entry.total_value);
                logical = logical.saturating_add(entry.logical_bytes);
                earliest = Some(earliest.map_or(entry.min_ns, |at| at.min(entry.min_ns)));
                latest = Some(latest.map_or(entry.max_ns, |at| at.max(entry.max_ns)));
            }
        }
        (count, total, logical, earliest, latest)
    }

    /// Merge small files of each table into larger ones without changing rows.
    ///
    /// Time tables are grouped by the epoch hour of their contents; a group is
    /// only eligible when every file lies wholly inside that hour. Files are
    /// immutable, so the currently open hour is compacted too instead of letting
    /// the manifest grow for an hour at a time. Dictionary files are merged as
    /// one group because frames are mounted for every query. Each pass is
    /// bounded so a large archive cannot monopolise DuckDB or rewrite the whole
    /// history at once.
    pub fn compact(
        &self,
        conn: &Connection,
        _now_ns: u64,
        stats: &mut crate::store::CompactStats,
    ) -> Result<()> {
        const HOUR_NS: u64 = 3_600_000_000_000;
        // Ingest writes several small files per upload. Compaction has to keep
        // up during an active hour too, otherwise the manifest grows for an
        // entire hour before any file becomes eligible and every commit (and
        // every query that resolves paths) pays for it. Files are immutable, so
        // merging files from the open hour is safe.
        const MAX_GROUPS_PER_TABLE: usize = 4;
        const MAX_GROUP_BYTES: u64 = 512 * 1024 * 1024;
        const MAX_GROUP_FILES: usize = 512;

        let mut pending: Vec<CompactionPending> = Vec::new();
        let pass_started = Instant::now();
        for def in parquet::TABLES {
            let table = def.name;
            let table_started = Instant::now();
            let entries: Vec<FileEntry> = self
                .catalog
                .lock()
                .tables
                .get(table)
                .cloned()
                .unwrap_or_default();
            let entry_count = entries.len();
            let time_table = matches!(
                table,
                "batches"
                    | "samples"
                    | "net_nodes"
                    | "net_edges"
                    | "sql_stats"
                    | "stacks"
                    | "stack_frames"
            );
            let dictionary_merge = table == "frames";
            if !time_table && !dictionary_merge {
                continue;
            }
            let mut groups: BTreeMap<u64, Vec<FileEntry>> = BTreeMap::new();
            if dictionary_merge {
                if entries.len() >= 2 {
                    groups.insert(0, entries);
                }
            } else {
                for entry in entries {
                    if entry.min_ns == 0 && entry.max_ns == u64::MAX {
                        // Legacy files without trustworthy bounds cannot be
                        // placed into an hour; leave them alone.
                        continue;
                    }
                    // Group by the start hour. Legacy `final-*.parquet` archives
                    // cover the hour plus a few seconds of the next one; skipping
                    // cross-hour entries left those files uncompacted forever.
                    let bucket = entry.min_ns / HOUR_NS;
                    groups.entry(bucket).or_default().push(entry);
                }
            }

            let group_count = groups.len();
            let mut merged_here = 0usize;
            for (_bucket, group) in groups {
                if merged_here >= MAX_GROUPS_PER_TABLE {
                    break;
                }
                if group.len() < 2 {
                    continue;
                }
                // Busy hours can hold far more than one bounded merge group.
                // Take the oldest files instead of skipping the hour forever.
                let mut group = group;
                group.sort_by(|a, b| a.min_ns.cmp(&b.min_ns).then_with(|| a.id.cmp(&b.id)));
                group.truncate(MAX_GROUP_FILES);
                let group_bytes: u64 = group.iter().map(|entry| entry.bytes).sum();
                if group_bytes > MAX_GROUP_BYTES {
                    continue;
                }
                let new_id = self.alloc_file_id();
                let (rel, _) = self.target_path(table, new_id);
                let tmp = self
                    .parquet_dir
                    .join(format!(".compact-{new_id}-{table}.parquet"));
                let tmp_sql = tmp.to_string_lossy().replace('\\', "/");
                let esc = |value: &str| value.replace('\'', "''");
                let paths: Vec<String> = group
                    .iter()
                    .map(|entry| self.resolve(&entry.path))
                    .collect();
                let relation = parquet_relation(table, &paths);
                let opts = "(FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 122880)";
                let expected_rows: u64 = group.iter().map(|entry| entry.rows).sum();
                let group_started = Instant::now();
                let group_files = group.len();

                let write_result = (|| -> Result<(u64, String, u64)> {
                    // Merge locally first. This gives every compaction mode the
                    // same local verification and a real byte size before the
                    // manifest is switched; uploading the verified local file
                    // also avoids reading the source objects from S3 twice.
                    conn.execute_batch(&format!(
                        "COPY (SELECT * FROM {relation}) TO '{}' {opts}",
                        esc(&tmp_sql)
                    ))
                    .map_err(|err| Error::Db(format!("compacting {table}: {err}")))?;
                    let actual: i64 = conn
                        .query_row(
                            &format!("SELECT COUNT(*) FROM read_parquet('{}')", esc(&tmp_sql)),
                            [],
                            |row| row.get(0),
                        )
                        .map_err(|err| {
                            Error::Db(format!("verifying compacted local {table}: {err}"))
                        })?;
                    let actual_rows = actual.max(0) as u64;
                    let bytes = std::fs::metadata(&tmp).map(|meta| meta.len()).unwrap_or(0);
                    if rel.starts_with("s3://") {
                        let remote = esc(&rel);
                        conn.execute_batch(&format!(
                            "COPY (SELECT * FROM read_parquet('{}')) TO '{remote}' {opts}",
                            esc(&tmp_sql)
                        ))
                        .map_err(|err| Error::Db(format!("uploading compacted {table}: {err}")))?;
                        let remote_count: i64 = conn
                            .query_row(
                                &format!("SELECT COUNT(*) FROM read_parquet('{remote}')"),
                                [],
                                |row| row.get(0),
                            )
                            .map_err(|err| {
                                Error::Db(format!("verifying compacted S3 {table}: {err}"))
                            })?;
                        if remote_count.max(0) as u64 != actual_rows {
                            return Err(Error::Db(format!(
                                "compacted S3 {table} row count mismatch ({} != {actual_rows})",
                                remote_count.max(0)
                            )));
                        }
                        self.cache_uploaded(&rel, &tmp);
                        Ok((actual_rows, rel.clone(), bytes))
                    } else {
                        let target = self.root.join(&rel);
                        if let Some(parent) = target.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        if target.exists() {
                            let _ = std::fs::remove_file(&target);
                        }
                        std::fs::rename(&tmp, &target)?;
                        Ok((actual_rows, rel.clone(), bytes))
                    }
                })();

                let (actual_rows, path, bytes) = match write_result {
                    Ok(value) => value,
                    Err(err) => {
                        let _ = std::fs::remove_file(&tmp);
                        tracing::warn!(
                            stage = "compact",
                            table,
                            files = group_files,
                            error = %err,
                            elapsed_ms = group_started.elapsed().as_millis() as u64,
                            "compaction skipped group"
                        );
                        continue;
                    }
                };
                let _ = std::fs::remove_file(&tmp);
                if actual_rows != expected_rows {
                    // A competing writer may have published a replacement for
                    // one of the source paths, or a pre-0.5.11 manifest may
                    // still describe stale metadata for the file on disk. The
                    // merged file is authoritative for the rows it contains;
                    // record the actual count instead of wedging compaction.
                    tracing::warn!(
                        stage = "compact",
                        table,
                        files = group_files,
                        expected_rows,
                        actual_rows,
                        "compacted group row count differs from manifest; using actual"
                    );
                }
                tracing::debug!(
                    stage = "compact_group",
                    table,
                    files = group_files,
                    expected_rows,
                    actual_rows,
                    group_bytes,
                    new_bytes = bytes,
                    elapsed_ms = group_started.elapsed().as_millis() as u64,
                    "compacted parquet group"
                );
                let new_entry = FileEntry {
                    id: new_id,
                    path,
                    min_ns: group.iter().map(|entry| entry.min_ns).min().unwrap_or(0),
                    max_ns: group.iter().map(|entry| entry.max_ns).max().unwrap_or(0),
                    min_id: group.iter().map(|entry| entry.min_id).min().unwrap_or(0),
                    max_id: group.iter().map(|entry| entry.max_id).max().unwrap_or(0),
                    rows: actual_rows,
                    bytes,
                    batch_count: group.iter().map(|entry| entry.batch_count).sum(),
                    total_value: group.iter().map(|entry| entry.total_value).sum(),
                    logical_bytes: group.iter().map(|entry| entry.logical_bytes).sum(),
                };
                let removed_ids: Vec<u64> = group.iter().map(|entry| entry.id).collect();
                pending.push(CompactionPending {
                    table,
                    removed_ids,
                    group_bytes,
                    new_entry,
                });
                merged_here += 1;
            }
            if group_count > 0 || entry_count > 0 {
                tracing::debug!(
                    stage = "compact_table",
                    table,
                    entries = entry_count,
                    groups = group_count,
                    merged = merged_here,
                    elapsed_ms = table_started.elapsed().as_millis() as u64,
                    "scanned table for compaction"
                );
            }
        }
        let pending_groups = pending.len();
        let published = self.publish_compaction(Some(conn), pending)?;
        tracing::debug!(
            stage = "compact_pass",
            pending_groups,
            published = published.len(),
            elapsed_ms = pass_started.elapsed().as_millis() as u64,
            "finished compaction pass"
        );
        for stat in published {
            stats.files_merged += stat.removed;
            stats.files_written += 1;
            stats.bytes_reclaimed = stats
                .bytes_reclaimed
                .saturating_add(stat.group_bytes.saturating_sub(stat.new_bytes));
        }
        Ok(())
    }

    pub fn clear(&self, conn: &Connection) -> Result<()> {
        let _publish = self.publish_lock.lock();
        self.publish(&Catalog::default(), Some(conn))?;
        for def in parquet::TABLES {
            let dir = self.parquet_dir.join(def.name);
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir)?;
        }
        clear_staging(conn)?;
        if let Some(cache) = &self.cache {
            cache.clear();
        }
        Ok(())
    }
}

fn collect_parquet_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_parquet_files(&path, out)?;
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("parquet") {
            out.push(path);
        }
    }
    Ok(())
}

pub(crate) fn parquet_relation(table: &str, paths: &[String]) -> String {
    if paths.is_empty() {
        return format!("empty_{table}");
    }
    let list = paths
        .iter()
        .map(|path| format!("'{}'", escape(path)))
        .collect::<Vec<_>>()
        .join(", ");
    format!("read_parquet([{list}], hive_partitioning=false, union_by_name=true)")
}

fn escape(value: &str) -> String {
    value.replace('\'', "''")
}

/// Create the small in-memory staging tables and typed empty tables. Staging
/// tables only ever hold the rows of the upload currently being written and are
/// emptied after its Parquet file commits. The empty tables give a stable schema
/// to queries that name no file.
pub(crate) fn create_staging(conn: &Connection) -> Result<()> {
    for def in parquet::TABLES {
        let stage = format!("stage_{}", def.name);
        let ddl = def.ddl.replace("{t}", &stage);
        let ddl = ddl.replacen("CREATE TABLE", "CREATE TEMP TABLE IF NOT EXISTS", 1);
        conn.execute_batch(&ddl)
            .map_err(|err| Error::Db(format!("creating temp staging table {}: {err}", def.name)))?;
    }
    Ok(())
}

/// Shared typed empty tables used as the schema-only relation for an empty
/// manifest span. They are created once on the shared DuckDB instance.
pub(crate) fn create_empty_tables(conn: &Connection) -> Result<()> {
    for def in parquet::TABLES {
        let empty = format!("empty_{}", def.name);
        let ddl = def.ddl.replace("{t}", &empty);
        conn.execute_batch(&ddl)
            .map_err(|err| Error::Db(format!("creating empty table {}: {err}", def.name)))?;
    }
    Ok(())
}

pub(crate) fn clear_staging(conn: &Connection) -> Result<()> {
    for def in parquet::TABLES {
        conn.execute_batch(&format!("DELETE FROM stage_{}", def.name))
            .map_err(|err| Error::Db(format!("clearing staging table {}: {err}", def.name)))?;
    }
    Ok(())
}

/// DuckDB reports an absent manifest either as an empty file match or as
/// HTTP 404 while checking the object. Other failures block publication.
fn is_missing_object_error(err: &Error) -> bool {
    matches!(err, Error::Db(message) if message.contains("No files found")
        || (message.contains("HTTP HEAD error checking") && message.contains("(HTTP 404 ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compaction_does_not_restore_a_pruned_source_file() {
        let root =
            std::env::temp_dir().join(format!("lidlesseye-compact-{}", uuid::Uuid::new_v4()));
        let state = NativeState::open(
            &root,
            root.join("parquet"),
            StorageMode::Disk,
            String::new(),
            None,
        )
        .unwrap();
        let entry = |id| FileEntry {
            id,
            path: format!("parquet/samples/{id}.parquet"),
            min_ns: 0,
            max_ns: 5,
            min_id: 0,
            max_id: u64::MAX,
            rows: 1,
            bytes: 1,
            batch_count: 0,
            total_value: 0,
            logical_bytes: 0,
        };
        state.commit("samples", entry(2)).unwrap();
        let merged = entry(3);
        let merged_path = root.join(&merged.path);
        std::fs::write(&merged_path, b"merged").unwrap();
        let published = state
            .publish_compaction(
                None,
                vec![CompactionPending {
                    table: "samples",
                    removed_ids: vec![1, 2],
                    group_bytes: 2,
                    new_entry: merged,
                }],
            )
            .unwrap();
        assert!(published.is_empty());
        assert_eq!(state.all_files()[0].1.id, 2);
        assert!(!merged_path.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_dictionary_time_bounds_come_from_the_hour_path() {
        let mut catalog = Catalog::default();
        catalog.tables.insert(
            "stack_frames".into(),
            vec![FileEntry {
                id: 1,
                path: "parquet/stack_frames/hour=499086/final-1.parquet".into(),
                min_ns: 0,
                max_ns: u64::MAX,
                min_id: 10,
                max_id: 20,
                rows: 100,
                bytes: 200,
                batch_count: 0,
                total_value: 0,
                logical_bytes: 0,
            }],
        );
        assert!(normalize_legacy_dictionary_bounds(&mut catalog));
        let entry = &catalog.tables["stack_frames"][0];
        assert_eq!(entry.min_ns, 499086 * 3600 * 1_000_000_000);
        assert_eq!(entry.max_ns, 499087 * 3600 * 1_000_000_000 - 1);
        // Frames are a global dictionary and stay unbounded.
        catalog.tables.insert(
            "frames".into(),
            vec![FileEntry {
                id: 2,
                path: "parquet/frames/hour=0/final-2.parquet".into(),
                min_ns: 0,
                max_ns: u64::MAX,
                min_id: 1,
                max_id: 2,
                rows: 10,
                bytes: 20,
                batch_count: 0,
                total_value: 0,
                logical_bytes: 0,
            }],
        );
        assert!(!normalize_legacy_dictionary_bounds(&mut catalog));
        assert_eq!(catalog.tables["frames"][0].max_ns, u64::MAX);
    }

    #[test]
    fn duplicate_manifest_entries_are_repaired() {
        let root = std::env::temp_dir().join(format!(
            "lidlesseye-native-duplicates-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let rel = "parquet/samples/00000000000000000042.parquet";
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"actual-file-bytes").unwrap();
        let entry = |rows: u64, bytes: u64| FileEntry {
            id: 42,
            path: rel.into(),
            min_ns: 100,
            max_ns: 200,
            min_id: 1,
            max_id: 2,
            rows,
            bytes,
            batch_count: 0,
            total_value: 0,
            logical_bytes: 0,
        };
        let mut catalog = Catalog {
            next_file: 7,
            ..Catalog::default()
        };
        catalog
            .tables
            .insert("samples".into(), vec![entry(5, 1), entry(9, 17)]);
        assert!(sanitize_catalog(&mut catalog, &root, StorageMode::Disk));
        let entries = &catalog.tables["samples"];
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].rows, 9);
        assert_eq!(entries[0].bytes, 17);
        assert!(catalog.next_file >= 43);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_missing_remote_object_counts_as_an_empty_manifest() {
        let missing = Error::Db(
            "reading the S3 storage manifest: IO Error: No files found that match the pattern"
                .into(),
        );
        assert!(is_missing_object_error(&missing));
        let not_found = Error::Db(
            "reading the S3 storage manifest: HTTP Error: HTTP HEAD error checking \
             's3://bucket/manifest.parquet' (HTTP 404 Not Found)"
                .into(),
        );
        assert!(is_missing_object_error(&not_found));

        let denied = Error::Db(
            "reading the S3 storage manifest: HTTP Error: HTTP GET error (HTTP 403 Forbidden)"
                .into(),
        );
        assert!(!is_missing_object_error(&denied));

        let corrupt = Error::Db("decoding the S3 storage manifest: expected value".into());
        assert!(!is_missing_object_error(&corrupt));
    }

    #[test]
    fn s3_cache_mirrors_hot_files_and_evicts_the_least_recently_used() {
        let root = std::env::temp_dir().join(format!(
            "lidlesseye-native-cache-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let base = "s3://bucket/prefix";
        let s3 = S3Config {
            bucket: "bucket".into(),
            prefix: "prefix".into(),
            endpoint: None,
            region: None,
            access_key_id: None,
            secret_access_key: None,
            use_ssl: None,
            url_style: None,
        };
        let mut state = NativeState::open(
            &root,
            root.join("parquet"),
            StorageMode::S3,
            base.into(),
            Some(s3),
        )
        .unwrap();
        state.cache.as_mut().unwrap().limit = 10;

        let first = root.join("first.tmp");
        let second = root.join("second.tmp");
        std::fs::write(&first, b"123456").unwrap();
        std::fs::write(&second, b"abcdef").unwrap();
        let first_remote = format!("{base}/samples/1.parquet");
        let second_remote = format!("{base}/samples/2.parquet");
        state.cache_uploaded(&first_remote, &first);
        state.cache_uploaded(&second_remote, &second);

        let first_local = state
            .cache
            .as_ref()
            .unwrap()
            .path_for(&first_remote, base)
            .unwrap();
        let second_local = state.resolve(&second_remote);
        assert!(Path::new(&second_local).starts_with(root.join("cache")));
        assert!(Path::new(&second_local).exists());
        // The first file is still readable during the grace period, then its
        // local mirror is purged and resolution falls back to the S3 URI.
        assert!(first_local.exists());
        {
            let cache = state.cache.as_ref().unwrap();
            let mut cache_state = cache.state.lock();
            for (_, since) in &mut cache_state.evicted {
                *since = Instant::now() - CACHE_EVICT_GRACE - Duration::from_secs(1);
            }
        }
        state.purge_retired(Duration::ZERO);
        assert!(!first_local.exists());
        assert_eq!(state.resolve(&first_remote), first_remote);
        assert_eq!(state.resolve(&second_remote), second_local);
        let _ = std::fs::remove_dir_all(&root);
    }
}
