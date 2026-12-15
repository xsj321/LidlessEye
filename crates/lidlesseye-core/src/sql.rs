//! SQL insights response shapes.
//!
//! The agent samples MySQL/PostgreSQL statements and ships per-window deltas.
//! These types are the dashboard-facing view of those observations: which
//! digests dominate the window, how their call rate moves, and the most recent
//! statements as they cross the cluster. Call counts are **observed**
//! statements from the kernel probe, not a database-side execution counter.

use serde::{Deserialize, Serialize};

/// `GET /api/v1/sql` response.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlInsights {
    pub from_ns: u64,
    pub until_ns: u64,
    pub step_ns: u64,
    #[serde(default)]
    pub summary: SqlSummary,
    /// Hottest SQL digests in the window, ordered by observed calls.
    #[serde(default)]
    pub hot: Vec<SqlHot>,
    /// Latest statements, one row per digest per bucket and endpoint pair.
    #[serde(default)]
    pub recent: Vec<SqlRecent>,
    /// Dense activity buckets across the window, for the overview trend.
    #[serde(default)]
    pub buckets: Vec<SqlBucket>,
    /// Per-digest activity series for the top statements, used by the stacked
    /// activity chart. Sparse: only non-zero buckets are present.
    #[serde(default)]
    pub stack: Vec<SqlStackSeries>,
    /// Calls in each bucket from statements beyond the top [`Self::stack`].
    #[serde(default)]
    pub stack_other: Vec<SqlPoint>,
    /// Values available for the filter pickers in the selected window. These
    /// are not narrowed by the current filter so a picker never loses its
    /// alternatives after the user chooses one.
    #[serde(default)]
    pub facets: SqlFacets,
}

/// Filter applied to every aggregate in [`SqlInsights`].
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlFilter {
    /// Case-insensitive terms matched against the statement text and digest.
    /// Every whitespace-separated term must match.
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub client: String,
    #[serde(default)]
    pub server: String,
}

impl SqlFilter {
    pub fn is_empty(&self) -> bool {
        self.query.trim().is_empty()
            && self.protocol.trim().is_empty()
            && self.client.trim().is_empty()
            && self.server.trim().is_empty()
    }
}

/// Distinct filter values observed in a SQL window.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlFacets {
    #[serde(default)]
    pub protocols: Vec<String>,
    #[serde(default)]
    pub clients: Vec<String>,
    #[serde(default)]
    pub servers: Vec<String>,
}

impl SqlInsights {
    /// Empty answer for a server with no tenant store or no collected SQL yet.
    pub fn empty(from_ns: u64, until_ns: u64, step_ns: u64) -> Self {
        SqlInsights {
            from_ns,
            until_ns,
            step_ns,
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlSummary {
    /// Distinct statement digests observed.
    pub statements: u64,
    /// Total observed statements.
    pub calls: u64,
    /// Observed statements per second over the selected window.
    pub calls_per_sec: f64,
    /// Distinct clients that issued SQL.
    pub clients: u64,
    /// Distinct servers that received SQL.
    pub servers: u64,
}

/// One hot SQL digest.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlHot {
    pub fingerprint: String,
    /// Representative statement text, suitable for an expandable detail view.
    pub sql: String,
    pub protocol: String,
    pub calls: u64,
    /// Fraction of all observed SQL calls in the window (0..1).
    pub share: f64,
    /// Observed calls per second over the selected window.
    pub rate: f64,
    pub clients: u64,
    pub servers: u64,
    /// Newest bucket in which this digest was observed.
    pub last_ns: u64,
    /// This digest's activity over time, sparse (only non-zero buckets).
    #[serde(default)]
    pub series: Vec<SqlPoint>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlPoint {
    pub at_ns: u64,
    pub calls: u64,
}

/// One statement's bucketed activity in the stacked SQL chart.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlStackSeries {
    pub fingerprint: String,
    pub sql: String,
    pub protocol: String,
    pub points: Vec<SqlPoint>,
    /// Endpoints observed for this digest, busiest first. A digest is shared
    /// across every pod that runs the same statement, so the chart needs this
    /// attribution to answer "which pod and container was this?" on hover.
    #[serde(default)]
    pub endpoints: Vec<SqlStackEndpoint>,
}

/// One endpoint pair observed for a SQL digest.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlStackEndpoint {
    pub client: String,
    pub server: String,
    pub client_container: String,
    pub server_container: String,
    pub client_pod: String,
    pub server_pod: String,
    pub calls: u64,
}

/// One recent SQL row: digest-level aggregate for a bucket and endpoint pair.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlRecent {
    pub bucket_ns: u64,
    pub fingerprint: String,
    pub sql: String,
    pub protocol: String,
    pub client: String,
    pub server: String,
    pub client_container: String,
    pub server_container: String,
    pub client_pod: String,
    pub server_pod: String,
    pub calls: u64,
}

/// One dense bucket of overall SQL activity.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SqlBucket {
    pub at_ns: u64,
    pub calls: u64,
    pub statements: u64,
}
