//! Physical Parquet layout shared by the native storage layer.
//!
//! Writes go straight from the DuckDB staging tables into immutable Parquet
//! files. This module only owns the table definitions, the file location
//! helper, and the DuckDB `httpfs` S3 connection setup; the manifest, file
//! lifecycle, compaction and queries live in [`crate::native`].

use std::path::{Path, PathBuf};

use duckdb::Connection;

use crate::error::{Error, Result};
use crate::store::S3Config;

/// One physical table and its CREATE TABLE body.
pub(crate) struct TableDef {
    pub name: &'static str,
    /// CREATE TABLE body (`{t}` is the table name).
    pub ddl: &'static str,
    /// Nanosecond time column used by legacy archive layout and migration.
    pub hour_column: Option<&'static str>,
}

pub(crate) const TABLES: &[TableDef] = &[
    // Dictionaries first: a stack row must be durable before the sample that
    // names it, so a crash between the two writes loses nothing that a reader
    // would try to resolve.
    TableDef {
        name: "stacks",
        ddl: "CREATE TABLE {t} (stack_id BIGINT PRIMARY KEY, frames BLOB NOT NULL)",
        hour_column: None,
    },
    // `stack_frames` is the relational form of `stacks.frames`. The packed blob
    // stays the authority (one row per stack, cheapest to write); this table
    // exists so DuckDB can join samples to frames without a read ever decoding
    // a stack in Rust, which is what let the dictionary cache grow to the point
    // of an OOM.
    TableDef {
        name: "stack_frames",
        ddl: "CREATE TABLE {t} (stack_id BIGINT NOT NULL, ord INTEGER NOT NULL, frame_id INTEGER NOT NULL)",
        hour_column: None,
    },
    TableDef {
        name: "frames",
        ddl: "CREATE TABLE {t} (frame_id INTEGER PRIMARY KEY, module VARCHAR NOT NULL, symbol VARCHAR NOT NULL, file VARCHAR NOT NULL, line INTEGER NOT NULL)",
        hour_column: None,
    },
    TableDef {
        name: "batches",
        ddl: "CREATE TABLE {t} (batch_id BIGINT PRIMARY KEY, profile_type VARCHAR NOT NULL, service_name VARCHAR NOT NULL, labels VARCHAR NOT NULL, start_ns BIGINT NOT NULL, end_ns BIGINT NOT NULL, total_value BIGINT NOT NULL, sample_count BIGINT NOT NULL, bytes BIGINT NOT NULL, created_ns BIGINT NOT NULL)",
        hour_column: Some("start_ns"),
    },
    TableDef {
        name: "samples",
        ddl: "CREATE TABLE {t} (batch_id BIGINT NOT NULL, profile_type VARCHAR NOT NULL, service_name VARCHAR NOT NULL, labels VARCHAR NOT NULL, start_ns BIGINT NOT NULL, end_ns BIGINT NOT NULL, stack_id BIGINT NOT NULL, value BIGINT NOT NULL)",
        hour_column: Some("start_ns"),
    },
    TableDef {
        name: "net_nodes",
        ddl: "CREATE TABLE {t} (bucket_ns BIGINT NOT NULL, node_id VARCHAR NOT NULL, namespace VARCHAR NOT NULL, workload VARCHAR NOT NULL, service VARCHAR NOT NULL, kind VARCHAR NOT NULL, k8s_node VARCHAR NOT NULL, rx_bytes BIGINT NOT NULL, tx_bytes BIGINT NOT NULL, connections BIGINT NOT NULL, retransmits BIGINT NOT NULL, pods BIGINT DEFAULT 0 NOT NULL, ready BIGINT DEFAULT 0 NOT NULL, instances VARCHAR DEFAULT '[]' NOT NULL, containers VARCHAR DEFAULT '[]' NOT NULL, workload_kind VARCHAR DEFAULT '' NOT NULL, PRIMARY KEY (bucket_ns, node_id))",
        hour_column: Some("bucket_ns"),
    },
    TableDef {
        name: "net_edges",
        ddl: "CREATE TABLE {t} (bucket_ns BIGINT NOT NULL, client_id VARCHAR NOT NULL, server_id VARCHAR NOT NULL, protocol VARCHAR NOT NULL, client_container VARCHAR DEFAULT '' NOT NULL, server_container VARCHAR DEFAULT '' NOT NULL, client_pod VARCHAR DEFAULT '' NOT NULL, server_pod VARCHAR DEFAULT '' NOT NULL, connections BIGINT NOT NULL, retransmits BIGINT NOT NULL, tx_bytes BIGINT NOT NULL, rx_bytes BIGINT NOT NULL, rtt_us_sum BIGINT NOT NULL, rtt_samples BIGINT NOT NULL, host VARCHAR DEFAULT '' NOT NULL, sql VARCHAR DEFAULT '' NOT NULL, PRIMARY KEY (bucket_ns, client_id, server_id, protocol, client_pod, server_pod, host, sql))",
        hour_column: Some("bucket_ns"),
    },
    // One row per observed SQL digest in one agent window and one endpoint
    // pair. `sql` is a representative statement for display; grouping uses
    // `fingerprint`, with literals already normalised by the agent.
    TableDef {
        name: "sql_stats",
        ddl: "CREATE TABLE {t} (bucket_ns BIGINT NOT NULL, fingerprint VARCHAR NOT NULL, sql VARCHAR DEFAULT '' NOT NULL, protocol VARCHAR NOT NULL, client_id VARCHAR NOT NULL, server_id VARCHAR NOT NULL, client_container VARCHAR DEFAULT '' NOT NULL, server_container VARCHAR DEFAULT '' NOT NULL, client_pod VARCHAR DEFAULT '' NOT NULL, server_pod VARCHAR DEFAULT '' NOT NULL, calls BIGINT NOT NULL, PRIMARY KEY (bucket_ns, fingerprint, protocol, client_id, server_id, client_container, server_container, client_pod, server_pod))",
        hour_column: Some("bucket_ns"),
    },
];

/// Local and remote placement of one store's Parquet files.
#[derive(Debug, Clone)]
pub(crate) struct ParquetState {
    /// `<root>/parquet` — local Parquet files, one subdir per table.
    pub dir: PathBuf,
    /// Full S3 key prefix including the tenant id, no trailing slash.
    prefix: String,
    bucket: String,
}

impl ParquetState {
    pub fn new(root: &Path, s3: Option<&S3Config>) -> Self {
        ParquetState {
            dir: root.join("parquet"),
            bucket: s3.map(|s| s.bucket.clone()).unwrap_or_default(),
            prefix: s3
                .map(|s| s.prefix.trim_matches('/').to_string())
                .unwrap_or_default(),
        }
    }

    pub fn s3_base(&self) -> String {
        if self.prefix.is_empty() {
            format!("s3://{}", self.bucket)
        } else {
            format!("s3://{}/{}", self.bucket, self.prefix)
        }
    }
}

/// Set up httpfs and S3 credentials on a connection. Idempotent.
pub(crate) fn configure_s3(conn: &Connection, s3: &S3Config) -> Result<()> {
    // LOAD first (fast path when the extension is already installed). Only if
    // that fails do we try INSTALL, which needs network on first use.
    if conn.execute_batch("LOAD httpfs").is_err() {
        conn.execute_batch("INSTALL httpfs")
            .map_err(|e| Error::Db(format!("INSTALL httpfs: {e}")))?;
        conn.execute_batch("LOAD httpfs")
            .map_err(|e| Error::Db(format!("LOAD httpfs: {e}")))?;
    }
    let set = |sql: String| -> Result<()> {
        conn.execute_batch(&sql)
            .map_err(|e| Error::Db(format!("S3 setting failed: {e}")))
    };
    // The bucket is part of every `s3://bucket/...` URI, not a global setting.
    if let Some(endpoint) = &s3.endpoint {
        set(format!("SET s3_endpoint='{}'", esc(endpoint)))?;
    }
    if let Some(region) = &s3.region {
        set(format!("SET s3_region='{}'", esc(region)))?;
    }
    if let Some(key) = &s3.access_key_id {
        set(format!("SET s3_access_key_id='{}'", esc(key)))?;
    }
    if let Some(secret) = &s3.secret_access_key {
        set(format!("SET s3_secret_access_key='{}'", esc(secret)))?;
    }
    let ssl = s3.use_ssl.unwrap_or(false);
    set(format!(
        "SET s3_use_ssl={}",
        if ssl { "true" } else { "false" }
    ))?;
    let style = s3.url_style.as_deref().unwrap_or("path");
    set(format!("SET s3_url_style='{}'", esc(style)))?;
    // `http_timeout` is in **seconds**, not milliseconds. Fifteen seconds is
    // longer than any healthy object read and short enough that a wedged socket
    // surfaces as a retryable error instead of a hang.
    let _ = conn.execute_batch("SET http_timeout=15");
    let _ = conn.execute_batch("SET http_retries=2");
    // Metadata caching is off by default in DuckDB. Both caches are keyed by
    // path, so they survive across queries and make repeated scans cheap.
    let _ = conn.execute_batch("SET enable_http_metadata_cache=true");
    let _ = conn.execute_batch("SET parquet_metadata_cache=true");
    Ok(())
}

fn esc(value: &str) -> String {
    value.replace('\'', "''")
}
