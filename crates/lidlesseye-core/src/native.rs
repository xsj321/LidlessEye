//! Native Parquet storage: bounded DuckDB staging + an atomic manifest.
//!
//! Every ingest commits its rows to a small Parquet file (or a small set of
//! files), records that file in `manifest.json`, and drops the staged rows.
//! Readers only ever name files from the manifest. There is no persistent hot
//! table, no ingest log and no converter.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use duckdb::Connection;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::parquet;
use crate::store::{S3Config, StorageMode};

const MANIFEST_VERSION: u32 = 1;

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
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|err| Error::Db(format!("encoding the storage manifest: {err}")))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)?;
        // `rename` replaces the destination atomically on both Unix and Windows.
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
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
        for entries in catalog.tables.values_mut() {
            entries
                .retain(|entry| entry.path.starts_with("s3://") || root.join(&entry.path).exists());
        }
        if catalog.next_file == 0 {
            catalog.next_file = 1;
        }
        catalog.save(&manifest)?;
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
            return path.to_string();
        }
        let p = self.root.join(path);
        p.to_string_lossy().replace('\\', "/")
    }

    /// SQL relation naming only files whose time range can overlap the window.
    /// Dictionary tables use their id range instead; callers that know the ids
    /// they need should use [`NativeState::span_ids`].
    pub fn span(&self, table: &str, from_ns: u64, until_ns: u64) -> String {
        let catalog = self.catalog.lock();
        let entries = catalog.tables.get(table);
        let Some(entries) = entries else {
            return format!("empty_{table}");
        };
        let is_dictionary = matches!(table, "frames" | "stacks" | "stack_frames");
        let mut paths: Vec<String> = entries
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
            .map(|entry| self.resolve(&entry.path))
            .collect();
        paths.sort();
        paths.dedup();
        parquet_relation(table, &paths)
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

    /// Replace a set of entries with one new entry in a single manifest write.
    pub fn replace_files_on(
        &self,
        conn: Option<&Connection>,
        table: &str,
        removed_ids: &[u64],
        new_entry: Option<FileEntry>,
    ) -> Result<Vec<FileEntry>> {
        let _publish = self.publish_lock.lock();
        let mut catalog = self.catalog.lock().clone();
        let mut removed = Vec::new();
        if let Some(entries) = catalog.tables.get_mut(table) {
            entries.retain(|entry| {
                if removed_ids.contains(&entry.id) {
                    removed.push(entry.clone());
                    false
                } else {
                    true
                }
            });
            if let Some(entry) = new_entry {
                entries.push(entry);
            }
        }
        self.publish(&catalog, conn)?;
        for entry in &removed {
            self.retire_entry(entry);
        }
        Ok(removed)
    }

    /// Persist a candidate catalog. Remote publish happens first.
    fn publish(&self, candidate: &Catalog, conn: Option<&Connection>) -> Result<()> {
        if self.mode == StorageMode::S3 {
            if self.remote_manifest_blocked.load(Ordering::Acquire) {
                return Err(Error::Db(
                    "the S3 storage manifest could not be read; refusing to overwrite it".into(),
                ));
            }
            let conn = conn.ok_or_else(|| {
                Error::Db("S3 manifest publication requires a DuckDB connection".into())
            })?;
            self.upload_manifest(conn, candidate)?;
        }
        let mut catalog = self.catalog.lock();
        *catalog = candidate.clone();
        catalog.save(&self.manifest)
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
        let bytes = match std::fs::read(&self.manifest) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        let catalog: Catalog = serde_json::from_slice(&bytes)
            .map_err(|err| Error::Db(format!("reading {}: {err}", self.manifest.display())))?;
        if catalog.version != MANIFEST_VERSION {
            return Err(Error::Db(format!(
                "unsupported storage manifest version {} in {}",
                catalog.version,
                self.manifest.display()
            )));
        }
        let _publish = self.publish_lock.lock();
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
            Ok(catalog) if catalog.version == MANIFEST_VERSION => {
                *self.catalog.lock() = catalog;
                self.catalog.lock().save(&self.manifest)?;
                self.remote_manifest_blocked.store(false, Ordering::Release);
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
    /// only eligible when every file lies wholly inside that hour and the hour
    /// is closed at `now_ns`. Dictionary files are merged as one group because
    /// frames are mounted for every query. Each pass is bounded so a large
    /// archive cannot monopolise DuckDB or rewrite the whole history at once.
    pub fn compact(
        &self,
        conn: &Connection,
        now_ns: u64,
        stats: &mut crate::store::CompactStats,
    ) -> Result<()> {
        const HOUR_NS: u64 = 3_600_000_000_000;
        const MAX_GROUPS_PER_TABLE: usize = 2;
        const MAX_GROUP_BYTES: u64 = 512 * 1024 * 1024;
        const MAX_GROUP_FILES: usize = 128;

        for def in parquet::TABLES {
            let table = def.name;
            let entries: Vec<FileEntry> = self
                .catalog
                .lock()
                .tables
                .get(table)
                .cloned()
                .unwrap_or_default();
            let time_table = matches!(
                table,
                "batches" | "samples" | "net_nodes" | "net_edges" | "stacks" | "stack_frames"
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
                    let bucket = entry.min_ns / HOUR_NS;
                    let bucket_end = bucket.saturating_add(1).saturating_mul(HOUR_NS);
                    if entry.max_ns > bucket_end || bucket_end > now_ns {
                        continue;
                    }
                    groups.entry(bucket).or_default().push(entry);
                }
            }

            let mut merged_here = 0usize;
            for (_bucket, group) in groups {
                if merged_here >= MAX_GROUPS_PER_TABLE {
                    break;
                }
                if group.len() < 2 || group.len() > MAX_GROUP_FILES {
                    continue;
                }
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
                let rows: u64 = group.iter().map(|entry| entry.rows).sum();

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
                    let bytes = std::fs::metadata(&tmp).map(|meta| meta.len()).unwrap_or(0);
                    if actual.max(0) as u64 != rows {
                        return Ok((actual.max(0) as u64, rel.clone(), bytes));
                    }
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
                        let _ = std::fs::remove_file(&tmp);
                        Ok((remote_count.max(0) as u64, rel.clone(), bytes))
                    } else {
                        let target = self.root.join(&rel);
                        if let Some(parent) = target.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        if target.exists() {
                            let _ = std::fs::remove_file(&target);
                        }
                        std::fs::rename(&tmp, &target)?;
                        Ok((actual.max(0) as u64, rel.clone(), bytes))
                    }
                })();

                let (actual_rows, path, bytes) = match write_result {
                    Ok(value) => value,
                    Err(err) => {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(err);
                    }
                };
                if actual_rows != rows {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(Error::Db(format!(
                        "compacted {table} row count mismatch ({actual_rows} != {rows})"
                    )));
                }
                let new_entry = FileEntry {
                    id: new_id,
                    path,
                    min_ns: group.iter().map(|entry| entry.min_ns).min().unwrap_or(0),
                    max_ns: group.iter().map(|entry| entry.max_ns).max().unwrap_or(0),
                    min_id: group.iter().map(|entry| entry.min_id).min().unwrap_or(0),
                    max_id: group.iter().map(|entry| entry.max_id).max().unwrap_or(0),
                    rows,
                    bytes,
                    batch_count: group.iter().map(|entry| entry.batch_count).sum(),
                    total_value: group.iter().map(|entry| entry.total_value).sum(),
                    logical_bytes: group.iter().map(|entry| entry.logical_bytes).sum(),
                };
                let removed_ids: Vec<u64> = group.iter().map(|entry| entry.id).collect();
                if let Err(err) =
                    self.replace_files_on(Some(conn), table, &removed_ids, Some(new_entry))
                {
                    return Err(err);
                }
                stats.files_merged += removed_ids.len();
                stats.files_written += 1;
                stats.bytes_reclaimed = stats
                    .bytes_reclaimed
                    .saturating_add(group_bytes.saturating_sub(bytes));
                merged_here += 1;
            }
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
        clear_staging(conn)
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

/// DuckDB's httpfs reports a non-existent remote file as "No files found".
/// Only that exact class of failure means the manifest was never published;
/// permission, connectivity and corrupt-object errors must be propagated.
fn is_missing_object_error(err: &Error) -> bool {
    err.to_string().contains("No files found")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_missing_remote_object_counts_as_an_empty_manifest() {
        let missing = Error::Db(
            "reading the S3 storage manifest: IO Error: No files found that match the pattern"
                .into(),
        );
        assert!(is_missing_object_error(&missing));

        let denied = Error::Db(
            "reading the S3 storage manifest: HTTP Error: HTTP GET error (HTTP 403 Forbidden)"
                .into(),
        );
        assert!(!is_missing_object_error(&denied));

        let corrupt = Error::Db("decoding the S3 storage manifest: expected value".into());
        assert!(!is_missing_object_error(&corrupt));
    }
}
