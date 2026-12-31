//! Core building blocks of LidlessEye: the profile model, the DuckDB-backed
//! store and the query engine.
//!
//! ```no_run
//! use lidlesseye_core::{
//!     Frame, ProfileType, QueryOptions, ReportBuilder, Selector, Store, StoreConfig,
//! };
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let store = Store::open(StoreConfig::new("./data"))?;
//!
//! let mut report = ReportBuilder::new("checkout", ProfileType::cpu(), 0, 10_000_000_000);
//! report.add_stack([Frame::new("/bin/checkout", "main")], 1_000_000);
//! store.append(&report.finish())?;
//!
//! let fg = lidlesseye_core::flamegraph(
//!     &store,
//!     &QueryOptions::new(ProfileType::cpu(), 0, 20_000_000_000, Selector::default()),
//! )?;
//! println!("{} nodes, total {}", fg.names.len(), fg.total);
//! # Ok(())
//! # }
//! ```

pub mod agent;
pub mod error;
pub mod folded;
pub mod migrate;
pub mod model;
pub(crate) mod native;
pub(crate) mod parquet;
pub mod pprof;
pub mod query;
pub mod queryid;
pub(crate) mod s3;
pub mod selector;
/// Service map types and query composition, re-exported from the dedicated
/// crate so existing `lidlesseye_core::servicemap::*` paths keep working.
pub use lidlesseye_servicemap as servicemap;
pub mod sql;
pub mod store;
pub mod tenant;
pub mod time;

pub use error::{Error, Result};
pub use folded::{FoldedOptions, decode as decode_folded};
pub use migrate::{MigrationStats, migrate_legacy};
pub use model::{
    Frame, FrameRef, MAX_LABEL_KEY_LEN, MAX_LABEL_VALUE_LEN, MAX_LABELS, ProfileType, Report,
    ReportBuilder, SERVICE_NAME_LABEL, StackSample, Unit,
};
pub use pprof::{PprofOptions, decode as decode_pprof};
pub use query::{
    AllocatorKind, DiffFlamegraph, DiffOptions, Flamegraph, QueryOptions, SeriesPoints, TimeSeries,
    TimeSeriesOptions, TopEntry, TopResult, TreeNode, diff, flamegraph, timeseries, top,
};
pub use selector::{MatchOp, Matcher, Selector, glob_match};
pub use servicemap::{
    MapEdge, MapHistogram, MapHistory, MapHistoryPoint, MapNode, NodeKind, ServiceEdge, ServiceMap,
    ServiceMapBatch, ServiceNode, SqlObservation, servicemap, servicemap_histogram,
    servicemap_history, sql_fingerprint,
};
pub use sql::{
    SqlBucket, SqlFacets, SqlFilter, SqlHot, SqlInsights, SqlPoint, SqlRecent, SqlStackEndpoint,
    SqlStackSeries, SqlSummary,
};
pub use store::{
    BatchMeta, CompactStats, DB_FILE, MAX_SCAN_ROWS, NetMetric, PruneStats, S3Config,
    SCHEMA_VERSION, SampleRow, ScanQuery, ScanResult, SeriesInfo, StorageMode, Store, StoreConfig,
    StoreLockStats, StoreStats, duckdb_version,
};
pub use tenant::{MAX_TENANT_LEN, TenantId, TenantInfo, TenantLimits, TenantStore};
pub use time::{now_ns, parse_duration_ns};
