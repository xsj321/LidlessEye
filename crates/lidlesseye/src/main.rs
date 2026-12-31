//! The `lidlesseye` command line tool.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use clap::{Args, Parser, Subcommand};
use lidlesseye::core::{ProfileType, QueryOptions, Selector, StoreConfig};
use lidlesseye::{Builder, PublisherConfig};

#[derive(Debug, Parser)]
#[command(
    name = "lidlesseye",
    version,
    about = "Continuous eBPF profiling with a DuckDB store",
    long_about = "LidlessEye profiles Linux processes with eBPF, stores the symbolized stacks in \
                  a DuckDB database and serves flamegraphs over HTTP.\n\n\
                  Serve and profile this machine:\n  lidlesseye serve --agent --data-dir ./data\n\n\
                  Run a central server and per-node agents:\n  lidlesseye serve --data-dir /var/lib/lidlesseye\n  lidlesseye collect --server http://lidlesseye:4040"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Run the HTTP server (and optionally the eBPF collector).
    /// Boxed: the serve args carry the whole storage/S3 configuration and are
    /// much larger than the other subcommands' arguments.
    Serve(Box<ServeArgs>),
    /// Run only the eBPF collector and push profiles to a server.
    Collect(CollectArgs),
    /// Import reports from files or stdin.
    Ingest(IngestArgs),
    /// Compact a running server's tenant Parquet files (manual maintenance).
    Flush(FlushArgs),
    /// Inspect a data directory from the terminal.
    Query(QueryArgs),
    /// Verify every tenant database and its stack/frame references.
    Fsck(FsckArgs),
    /// Print build and platform information.
    Info,
}

#[derive(Debug, Args)]
struct ServeArgs {
    #[arg(long, env = "LIDLESSEYE_DATA_DIR", default_value = "./lidlesseye-data")]
    data_dir: PathBuf,
    #[arg(long, env = "LIDLESSEYE_LISTEN", default_value = "0.0.0.0:4040")]
    listen: String,
    /// Delete profiles older than this (`7d`, `24h`, `0` to keep everything).
    #[arg(long, default_value = "7d")]
    retention: String,
    /// Soft cap for retained data (`50GB`, `0` for unlimited).
    #[arg(long, default_value = "50GB")]
    max_disk: String,
    /// Worker threads DuckDB may use per tenant (default: all cores).
    #[arg(long)]
    duckdb_threads: Option<usize>,
    /// DuckDB `memory_limit`, e.g. `4GB` (default: 1GB).
    ///
    /// Caps the hash tables behind a wide `GROUP BY`. It must fit inside the
    /// container's memory limit: DuckDB will use this much before spilling, and
    /// the OOM killer takes the whole server with it.
    #[arg(long)]
    duckdb_memory_limit: Option<String>,
    /// How many store reads may run at once (default 6, `0` for no limit).
    ///
    /// Reads run on blocking threads, so an uncapped number of them turns a
    /// burst of dashboard queries into a burst of threads that all queue on
    /// one DuckDB connection. Six lets the dashboard's independent panels run
    /// together while still keeping the queue in async land, where waiting is
    /// nearly free and the runtime keeps answering `/api/v1/health`.
    #[arg(long, env = "LIDLESSEYE_QUERY_CONCURRENCY", default_value = "6")]
    query_concurrency: usize,
    /// Sample rows per DuckDB statement in a wide scan (default 1200000).
    ///
    /// Wider chunks mean fewer statement setups and dictionary scans. DuckDB's
    /// memory limit spills the hash tables when a chunk is still too large;
    /// `0` disables chunking entirely and relies on spill alone.
    #[arg(long, env = "LIDLESSEYE_SCAN_CHUNK_ROWS", default_value = "1200000")]
    scan_chunk_rows: u64,
    /// Physical storage backend: `disk` (local Parquet,
    /// default) or `s3` (same hot tier, verified S3 archive). Legacy values
    /// `duckdb` and `parquet` are mapped with a warning; migrate old data first.
    #[arg(long, env = "LIDLESSEYE_STORAGE_MODE", default_value = "disk")]
    storage_mode: String,
    /// S3 bucket for Parquet mode.
    #[arg(long, env = "LIDLESSEYE_S3_BUCKET")]
    s3_bucket: Option<String>,
    /// S3 key prefix for Parquet mode.
    #[arg(long, env = "LIDLESSEYE_S3_PREFIX", default_value = "lidlesseye")]
    s3_prefix: String,
    /// S3 endpoint host:port for S3-compatible stores (e.g. MinIO).
    #[arg(long, env = "LIDLESSEYE_S3_ENDPOINT")]
    s3_endpoint: Option<String>,
    /// S3 region.
    #[arg(long, env = "LIDLESSEYE_S3_REGION")]
    s3_region: Option<String>,
    /// S3 access key id.
    #[arg(long, env = "LIDLESSEYE_S3_ACCESS_KEY")]
    s3_access_key: Option<String>,
    /// S3 secret access key.
    #[arg(long, env = "LIDLESSEYE_S3_SECRET_KEY")]
    s3_secret_key: Option<String>,
    /// Use HTTPS for the S3 endpoint (MinIO test setups use false).
    #[arg(long, env = "LIDLESSEYE_S3_USE_SSL")]
    s3_use_ssl: Option<bool>,
    /// S3 URL style: `path` (MinIO) or `host` (AWS).
    #[arg(long, env = "LIDLESSEYE_S3_URL_STYLE")]
    s3_url_style: Option<String>,
    #[arg(long, env = "LIDLESSEYE_AUTH_TOKEN")]
    auth_token: Option<String>,
    /// Bind a bearer token to a tenant: `--tenant-token <token>=<tenant>`
    /// (repeatable). Implies authentication is required. Also read from
    /// `LIDLESSEYE_TENANT_TOKENS` as a comma-separated list, so a deployment
    /// can keep tokens out of the pod spec.
    #[arg(
        long = "tenant-token",
        env = "LIDLESSEYE_TENANT_TOKENS",
        value_delimiter = ',',
        value_parser = parse_tenant_token
    )]
    tenant_tokens: Vec<(String, String)>,
    /// Only allow these tenants (repeatable). Default: any valid id.
    #[arg(long = "allowed-tenant")]
    allowed_tenants: Vec<String>,
    /// Request header carrying the tenant id.
    #[arg(long, default_value = "X-Scope-OrgID")]
    tenant_header: String,
    /// Maximum number of tenants this server will host.
    #[arg(long, default_value_t = 1000)]
    max_tenants: usize,
    /// Per-tenant limit, `<tenant>:<field>=<value>` (repeatable). Fields:
    /// `retention` (`30d`), `max_disk` (`200GB`), `max_series` (`50000`).
    /// `0` means "inherit the server default".
    #[arg(long = "tenant-limit", value_parser = parse_tenant_limit)]
    tenant_limit: Vec<(String, String, String)>,
    /// Tenant the built-in agent writes to.
    #[arg(long, default_value = "default")]
    tenant: String,
    /// CORS origin, `*` for any.
    #[arg(long)]
    cors: Option<String>,
    /// Reject ingest requests.
    #[arg(long)]
    read_only: bool,
    /// Start the eBPF collector in this process (Linux + root).
    #[arg(long)]
    agent: bool,
    /// Service name for collected profiles (default: process name).
    #[arg(long)]
    service_name: Option<String>,
    /// Extra label, `key=value` (repeatable).
    #[arg(long = "label", value_parser = parse_label)]
    labels: Vec<(String, String)>,
    /// CPU sampling frequency in Hz.
    #[arg(long, default_value_t = 99)]
    frequency: u64,
    /// Collector flush interval (`10s`, `5s`).
    #[arg(long, default_value = "10s")]
    flush: String,
    /// Deprecated pre-0.5.0 storage flush interval; accepted and ignored.
    #[arg(long, hide = true)]
    flush_interval: Option<String>,
    /// Deprecated pre-0.5.0 local archive TTL; accepted and ignored.
    #[arg(long, hide = true)]
    parquet_local_ttl: Option<String>,
    #[arg(long)]
    no_cpu: bool,
    #[arg(long)]
    no_offcpu: bool,
    /// Do not attach the `k8s_*` labels derived from each process's cgroup.
    #[arg(long)]
    no_k8s_labels: bool,
    /// Do not read pod metadata from the Kubernetes API. Leaves series named
    /// after the process, as they are outside a cluster.
    #[arg(long)]
    no_k8s_pod_metadata: bool,
    /// How often the pod metadata cache is refreshed.
    #[arg(long, default_value = "30s")]
    k8s_pod_refresh: String,
    /// Do not build the service map (network topology) from `/proc`.
    #[arg(long)]
    no_netmap: bool,
}

#[derive(Debug, Args)]
struct CollectArgs {
    /// LidlessEye server base URL.
    #[arg(long, env = "LIDLESSEYE_SERVER")]
    server: String,
    #[arg(long, env = "LIDLESSEYE_AUTH_TOKEN")]
    auth_token: Option<String>,
    /// Tenant to write to on the server.
    #[arg(long, default_value = "default")]
    tenant: String,
    /// Header the server reads the tenant from. Defaults to the alias the
    /// server always accepts, so it survives a server-side rename.
    #[arg(long, default_value = "X-Tenant-Id")]
    tenant_header: String,
    #[arg(long)]
    service_name: Option<String>,
    #[arg(long = "label", value_parser = parse_label)]
    labels: Vec<(String, String)>,
    #[arg(long, default_value_t = 99)]
    frequency: u64,
    #[arg(long, default_value = "10s")]
    flush: String,
    #[arg(long)]
    no_cpu: bool,
    #[arg(long)]
    no_offcpu: bool,
    /// Do not attach the `k8s_*` labels derived from each process's cgroup.
    #[arg(long)]
    no_k8s_labels: bool,
    /// Do not read pod metadata from the Kubernetes API. Leaves series named
    /// after the process, as they are outside a cluster.
    #[arg(long)]
    no_k8s_pod_metadata: bool,
    /// How often the pod metadata cache is refreshed.
    #[arg(long, default_value = "30s")]
    k8s_pod_refresh: String,
    /// Do not build the service map (network topology) from `/proc`.
    #[arg(long)]
    no_netmap: bool,
    /// Reports waiting for upload before new ones are dropped (memory bound).
    #[arg(long, default_value_t = 256)]
    report_queue: usize,
    /// Service-map windows waiting for upload before new ones are dropped.
    #[arg(long, default_value_t = 64)]
    map_queue: usize,
    /// Stop after this long (used by tests); run forever by default.
    #[arg(long)]
    duration: Option<String>,
}

#[derive(Debug, Args)]
struct IngestArgs {
    /// Write directly into this data directory.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Or push to a running server.
    #[arg(long)]
    server: Option<String>,
    #[arg(long, env = "LIDLESSEYE_AUTH_TOKEN")]
    auth_token: Option<String>,
    /// Tenant to import into.
    #[arg(long, default_value = "default")]
    tenant: String,
    /// Header the server reads the tenant from, when `--server` is used.
    #[arg(long, default_value = "X-Tenant-Id")]
    tenant_header: String,
    /// Input format: `json`, `pprof` or `folded`.
    #[arg(long, default_value = "json")]
    format: String,
    /// Service name, required by `folded` and used for `pprof` without one.
    #[arg(long)]
    service_name: Option<String>,
    /// Profile type override (`cpu`, `wall`, `alloc_space`, ...).
    #[arg(long)]
    profile_type: Option<String>,
    /// Report files; reads stdin when empty.
    files: Vec<PathBuf>,
}

#[derive(Debug, Args)]
struct FlushArgs {
    /// Running LidlessEye server whose tenant Parquet should be compacted.
    #[arg(long, env = "LIDLESSEYE_SERVER")]
    server: String,
    #[arg(long, env = "LIDLESSEYE_AUTH_TOKEN")]
    auth_token: Option<String>,
    /// Tenant whose Parquet files should be compacted.
    #[arg(long, default_value = "default")]
    tenant: String,
    /// Header the server reads the tenant from.
    #[arg(long, default_value = "X-Tenant-Id")]
    tenant_header: String,
}

#[derive(Debug, Args)]
struct QueryArgs {
    #[arg(long, env = "LIDLESSEYE_DATA_DIR", default_value = "./lidlesseye-data")]
    data_dir: PathBuf,
    /// Tenant to inspect.
    #[arg(long, default_value = "default")]
    tenant: String,
    #[arg(long, default_value = "cpu")]
    profile_type: String,
    /// Start of the range: `1h`, `30m`, `7d` (relative) or RFC3339.
    #[arg(long, default_value = "1h")]
    from: String,
    #[arg(long)]
    until: Option<String>,
    #[arg(long)]
    service: Option<String>,
    #[arg(long = "selector")]
    raw_selector: Option<String>,
    /// Print the top N functions instead of the tree.
    #[arg(long)]
    top: bool,
    #[arg(long, default_value_t = 25)]
    limit: usize,
    /// Print the call tree instead of the top table.
    #[arg(long)]
    tree: bool,
    /// Hide nodes below this percentage of total.
    #[arg(long, default_value_t = 1.0)]
    min_percent: f64,
    /// Split the profile on this label (`service_name`, `pod`, ...).
    #[arg(long)]
    group_by: Option<String>,
}

#[derive(Debug, Args)]
struct FsckArgs {
    #[arg(long, env = "LIDLESSEYE_DATA_DIR", default_value = "./lidlesseye-data")]
    data_dir: PathBuf,
    /// Only check this tenant (default: every tenant).
    #[arg(long)]
    tenant: Option<String>,
    /// Drop rows with dangling stack/frame references (keeps the database file).
    #[arg(long)]
    fix: bool,
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(4)
        // Blocking work is bounded on purpose. Rust's default is 512 threads,
        // and every one of them held a DuckDB read while the per-tenant
        // connection could only serve them one at a time; a real cluster
        // reached 1500 threads and then could not fork at all. Reads are now
        // also capped at the HTTP layer (`--query-concurrency`), so this is
        // the backstop rather than the mechanism.
        .max_blocking_threads(64)
        .thread_name("lidlesseye")
        .build()
        .context("failed to start the tokio runtime")?;
    runtime.block_on(run(cli))
}

async fn run(cli: Cli) -> anyhow::Result<()> {
    match cli.command {
        Command::Serve(args) => serve(*args).await,
        Command::Collect(args) => collect(args).await,
        Command::Ingest(args) => ingest(args).await,
        Command::Query(args) => query(args),
        Command::Flush(args) => flush(args).await,
        Command::Fsck(args) => fsck(args),
        Command::Info => {
            println!("lidlesseye {}", env!("CARGO_PKG_VERSION"));
            println!(
                "storage: DuckDB {} (schema v{})",
                lidlesseye::core::duckdb_version(),
                lidlesseye::core::SCHEMA_VERSION
            );
            println!(
                "ebpf support: {}",
                if cfg!(target_os = "linux") {
                    "yes"
                } else {
                    "no (Linux only)"
                }
            );
            println!(
                "ui assets embedded: {}",
                !lidlesseye::server::ui_assets().is_empty()
            );
            Ok(())
        }
    }
}

async fn serve(args: ServeArgs) -> anyhow::Result<()> {
    lidlesseye::init_tracing("lidlesseye=info,lidlesseye_core=info,tower_http=warn");
    if args.flush_interval.is_some() {
        eprintln!(
            "warning: --flush-interval is deprecated and ignored; \
             Parquet is committed on every ingest"
        );
    }
    if args.parquet_local_ttl.is_some() {
        eprintln!("warning: --parquet-local-ttl is deprecated and ignored");
    }
    let labels: BTreeMap<String, String> = args.labels.into_iter().collect();
    let retention = parse_optional_duration(&args.retention)?;
    let max_disk = parse_optional_bytes(&args.max_disk)?;

    let storage_mode = match args.storage_mode.to_ascii_lowercase().as_str() {
        "disk" | "" => lidlesseye_core::StorageMode::Disk,
        "s3" => lidlesseye_core::StorageMode::S3,
        // Legacy values stay parseable so an old Helm values file produces an
        // explicit migration error rather than an empty in-memory store.
        "parquet" | "parquet-s3" => lidlesseye_core::StorageMode::Parquet,
        "duckdb" => lidlesseye_core::StorageMode::DuckDb,
        other => anyhow::bail!("unknown --storage-mode `{other}` (use disk or s3)"),
    };
    let s3 = args
        .s3_bucket
        .as_ref()
        .map(|bucket| lidlesseye_core::S3Config {
            bucket: bucket.clone(),
            prefix: args.s3_prefix.clone(),
            endpoint: args.s3_endpoint.clone(),
            region: args.s3_region.clone(),
            access_key_id: args.s3_access_key.clone(),
            secret_access_key: args.s3_secret_key.clone(),
            use_ssl: args.s3_use_ssl,
            url_style: args.s3_url_style.clone(),
        });
    let mut builder = Builder::new()
        .data_dir(&args.data_dir)
        .listen(&args.listen)
        .retention(retention)
        .max_disk_bytes(max_disk)
        .duckdb_threads(args.duckdb_threads)
        .duckdb_memory_limit(args.duckdb_memory_limit)
        .query_concurrency(Some(args.query_concurrency))
        .scan_chunk_rows(args.scan_chunk_rows)
        .storage_mode(storage_mode);
    if let Some(s3) = s3 {
        builder = builder.s3(s3);
    }
    builder = builder
        .auth_token(args.auth_token.clone())
        .cors(args.cors.clone())
        .read_only(args.read_only)
        .agent(args.agent)
        .labels(labels)
        .frequency_hz(args.frequency)
        .flush_interval(parse_duration(&args.flush)?)
        .collect_cpu(!args.no_cpu)
        .collect_off_cpu(!args.no_offcpu)
        .collect_heap(true)
        .enrich_kubernetes_labels(!args.no_k8s_labels)
        .k8s_pod_metadata(!args.no_k8s_pod_metadata)
        .k8s_pod_refresh(parse_duration(&args.k8s_pod_refresh)?)
        .collect_netmap(!args.no_netmap)
        .tenant(args.tenant)
        .tenant_header(args.tenant_header)
        .max_tenants(args.max_tenants);
    for (token, tenant) in args.tenant_tokens {
        builder = builder.tenant_token(token, tenant);
    }
    if !args.allowed_tenants.is_empty() {
        builder = builder.allowed_tenants(args.allowed_tenants);
    }
    for (tenant, limits) in assemble_tenant_limits(&args.tenant_limit)? {
        builder = builder.tenant_limits(tenant, limits);
    }
    if let Some(name) = args.service_name {
        builder = builder.service_name(name);
    }

    let eye = builder.build().await?;
    println!(
        "LidlessEye {} listening on {}",
        env!("CARGO_PKG_VERSION"),
        eye.base_url()
    );
    println!("  data dir : {}", eye.data_dir().display());
    println!("  dashboard: {}/", eye.base_url());
    if args.agent {
        println!("  eBPF     : collecting at {} Hz", args.frequency);
    }
    eye.run().await?;
    Ok(())
}

#[cfg(target_os = "linux")]
/// Start the service map collector, or `None` outside a cluster (without pod
/// metadata a socket peer cannot be named, and the map would be one node).
fn start_netmap<F>(
    refresh: Duration,
    interval: Duration,
    sink: F,
) -> Option<lidlesseye::netmap::NetMapHandle>
where
    F: Fn(lidlesseye::core::ServiceMapBatch) + Send + Sync + 'static,
{
    let pods = lidlesseye::k8s::start_cluster_pod_index(refresh)?;
    let services = lidlesseye::k8s::start_service_index(refresh);
    let mut config = lidlesseye::netmap::NetMapConfig::new(pods);
    config.interval = interval.max(Duration::from_secs(2));
    config.services = services;
    Some(lidlesseye::netmap::start(config, sink))
}

async fn report_agent_status(publisher: &lidlesseye::PublisherHandle, state: &str) {
    #[cfg(target_os = "linux")]
    let node = lidlesseye::ebpf::procfs::hostname();
    #[cfg(not(target_os = "linux"))]
    let node = String::from("unknown");
    let id = std::env::var("HOSTNAME").unwrap_or_else(|_| node.clone());
    let (dropped_reports, dropped_maps) = publisher.drop_stats();
    let report = lidlesseye::core::agent::AgentReport {
        id,
        node,
        version: env!("CARGO_PKG_VERSION").into(),
        state: state.into(),
        probes: lidlesseye::ebpf::diagnostics::snapshot(),
        dropped_reports,
        dropped_maps,
    };
    if let Err(error) = publisher.report_agent_status(&report).await {
        tracing::debug!(%error, "could not publish agent diagnostics");
    }
}

async fn collect(args: CollectArgs) -> anyhow::Result<()> {
    lidlesseye::init_tracing("lidlesseye=info");
    if !cfg!(target_os = "linux") {
        bail!("the eBPF collector requires Linux");
    }
    let mut cfg = PublisherConfig::new(&args.server);
    cfg.auth_token = args.auth_token;
    cfg.tenant = Some(args.tenant.clone());
    cfg.tenant_header = args.tenant_header.clone();
    cfg.report_queue = args.report_queue;
    cfg.map_queue = args.map_queue;
    let (publisher, uploader) = lidlesseye::publisher::start(cfg)?;
    println!(
        "pushing profiles to {} as tenant `{}`",
        publisher.endpoint(),
        args.tenant
    );
    // Wait for the server before sampling: on a fresh cluster the DaemonSet is
    // scheduled before the Service has endpoints, and profiles produced in that
    // window are dropped after their retries run out.
    if !publisher
        .wait_until_ready(std::time::Duration::from_secs(60))
        .await
    {
        eprintln!(
            "warning: {} did not answer within 60s, collecting anyway",
            publisher.endpoint()
        );
    }

    let labels: BTreeMap<String, String> = args.labels.into_iter().collect();
    let pod_refresh = parse_duration(&args.k8s_pod_refresh)?;
    // Profiles only need the pods on this node, but the service map resolves
    // peers by address, so it needs the cluster-wide index as well.
    let pods = if !args.no_k8s_labels && !args.no_k8s_pod_metadata {
        lidlesseye::k8s::start_pod_index(pod_refresh)
    } else {
        None
    };
    // The Go heap reader is opt-in per workload. The agent keeps the allow
    // list the server hands out and the collector consults it on every flush,
    // so "switched on" is enforced in one place. An empty list means the agent
    // reads no heaps at all, which is the default.
    let go_heap_workloads = Arc::new(parking_lot::RwLock::new(HashMap::new()));
    let collector_cfg = lidlesseye::ebpf::CollectorConfig {
        service_name: args.service_name,
        labels,
        frequency_hz: args.frequency,
        flush_interval: parse_duration(&args.flush)?,
        collect_cpu: !args.no_cpu,
        collect_off_cpu: !args.no_offcpu,
        collect_heap: true,
        go_heap_workloads: go_heap_workloads.clone(),
        enrich_kubernetes_labels: !args.no_k8s_labels,
        pods: pods.clone(),
        ..Default::default()
    };
    #[cfg(target_os = "linux")]
    if let Some(index) = pods.clone() {
        let publisher = publisher.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(45));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Give the node-local pod index time to complete its first refresh.
            tick.tick().await;
            loop {
                tick.tick().await;
                let index = index.clone();
                let Ok(reports) =
                    tokio::task::spawn_blocking(move || process_memory::snapshot(&index)).await
                else {
                    continue;
                };
                if !reports.is_empty()
                    && let Err(error) = publisher.report_process_memory(&reports).await
                {
                    tracing::debug!(%error, "could not publish per-process memory");
                }
            }
        });
    }
    let sink = publisher.clone();
    // Follow the server's switchboard. It is polled rather than pushed so an
    // agent that was down when a workload was switched on still picks it up,
    // and the interval is the same order as the collection window: a switch
    // that takes effect within one flush is quick enough to feel immediate.
    {
        let publisher = publisher.clone();
        let go_heap_workloads = go_heap_workloads.clone();
        tokio::spawn(async move {
            loop {
                match publisher.directives().await {
                    Ok(workloads) => {
                        // The guard is scoped tightly: a parking_lot guard is
                        // not `Send`, so holding one across an await makes the
                        // whole task non-Send and `tokio::spawn` refuses it.
                        let mut guard = go_heap_workloads.write();
                        guard.clear();
                        for workload in workloads {
                            guard.insert(workload, true);
                        }
                    }
                    Err(err) => {
                        tracing::debug!("profiling directives: {err}");
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
        });
    }
    use lidlesseye::core::agent::ProbeState;
    let handle = match lidlesseye::ebpf::start(collector_cfg, move |report| sink.send(report)) {
        Ok(handle) => handle,
        Err(error) => {
            lidlesseye::ebpf::diagnostics::record(
                "collector",
                "Profile collector",
                ProbeState::Error,
                0,
                None,
                Some(error.clone()),
            );
            report_agent_status(&publisher, "failed").await;
            return Err(anyhow::Error::msg(error));
        }
    };

    #[cfg(target_os = "linux")]
    let mut netmap = if args.no_netmap {
        lidlesseye::ebpf::diagnostics::record(
            "network",
            "Service map",
            ProbeState::Disabled,
            0,
            None,
            None,
        );
        None
    } else {
        start_netmap(pod_refresh, parse_duration(&args.flush)?, {
            let publisher = publisher.clone();
            move |batch| publisher.send_servicemap(batch)
        })
    };

    {
        let publisher = publisher.clone();
        tokio::spawn(async move {
            loop {
                report_agent_status(&publisher, "running").await;
                tokio::time::sleep(Duration::from_secs(20)).await;
            }
        });
    }

    // Say what each switch is doing, every cycle.
    //
    // Two failure modes made this necessary. A reader that is on but cannot
    // deliver (a Go image without a symbol table) showed up as a switch that
    // was silently quiet, which is the outcome this project keeps refusing to
    // leave unexplained. And a reader that *is* delivering showed up as
    // `unknown`, because the only rows ever written were failures: the page
    // could not tell "working" from "never heard of it". Both are answered by
    // reporting the state of every workload whose switch is on, whether that
    // state is good news or bad.
    #[cfg(target_os = "linux")]
    {
        let watcher = handle.watcher();
        let publisher = publisher.clone();
        let switched = go_heap_workloads.clone();
        // Workloads already warned about, so a permanent condition logs once
        // per process lifetime instead of every thirty seconds.
        let warned = std::sync::Arc::new(parking_lot::Mutex::new(std::collections::BTreeSet::<
            String,
        >::new()));
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                // Detection is independent of the switch: report every Go
                // workload the collector found, so the Memory page can list it
                // and offer the switch. Without this the page would only ever
                // show workloads whose reader is already on, and a Go service
                // nobody switched on would stay invisible.
                for (workload, detected, attached) in watcher.go_workloads() {
                    if !workload.contains('/') {
                        // Coverage is keyed by `namespace/workload`; a group
                        // without both labels cannot be named by a switch.
                        continue;
                    }
                    if let Err(err) = publisher
                        .report_coverage(&workload, detected, attached)
                        .await
                    {
                        tracing::debug!(%workload, "could not report Go detection: {err}");
                    }
                }
                let requested: Vec<String> = switched.read().keys().cloned().collect();
                if requested.is_empty() {
                    continue;
                }
                let read = watcher.heap_read();
                let rejected = watcher.heap_rejected();
                let last = |name: &str| name.rsplit('/').next().unwrap_or(name).to_string();
                // One verdict per switched-on workload, plus one under the name
                // the profile is filed under. Those are not the same string: the
                // switch says `default/kube-prometheus-stack-prometheus-node-exporter`
                // while the profiles land under `node-profiles`, and the page
                // that shows coverage asks with the second. Reporting only the
                // first leaves a working reader looking unknown.
                let mut verdicts: Vec<(String, &'static str, Option<&'static str>)> =
                    Vec::with_capacity(requested.len() * 2);
                for workload in &requested {
                    let delivered: Vec<&(String, String)> = read
                        .iter()
                        .filter(|(service, switch)| {
                            switch == workload
                                || service == workload
                                || last(switch) == last(workload)
                                || last(service) == last(workload)
                        })
                        .collect();
                    if !delivered.is_empty() {
                        verdicts.push((workload.clone(), "active", None));
                        for (service, _) in delivered {
                            if service != workload {
                                verdicts.push((service.clone(), "active", None));
                            }
                        }
                        continue;
                    }
                    let stripped = rejected.iter().any(|(entry, reason, _)| {
                        (reason == "stripped" || reason == "stripped go")
                            && (entry == workload || last(entry) == last(workload))
                    });
                    // A workload that is switched on, has nothing to read yet
                    // and no rejection is simply new: saying `no_samples` would
                    // be true but useless, and saying nothing leaves the page
                    // guessing.
                    let (state, reason) = if stripped {
                        ("degraded", Some("binary_stripped"))
                    } else {
                        ("active", Some("no_samples"))
                    };
                    verdicts.push((workload.clone(), state, reason));
                }
                let pod = std::env::var("LIDLESSEYE_POD_NAME")
                    .unwrap_or_else(|_| lidlesseye_ebpf::procfs::hostname());
                for (workload, state, reason) in verdicts {
                    if state == "degraded" {
                        // Once per workload per process lifetime: the reader
                        // keeps rejecting at every scan, and repeating the same
                        // warning would bury everything else.
                        let first = {
                            let mut seen = warned.lock();
                            seen.insert(workload.clone())
                        };
                        if first {
                            let processes = rejected
                                .iter()
                                .filter(|(entry, reason, _)| {
                                    (reason == "stripped" || reason == "stripped go")
                                        && (entry == &workload || last(entry) == last(&workload))
                                })
                                .map(|(_, _, count)| *count)
                                .sum::<u64>();
                            tracing::warn!(
                                workload = %workload,
                                processes,
                                "the Go heap switch cannot read this image: it has no symbol table"
                            );
                        }
                    } else {
                        // A workload that recovered should be able to warn
                        // again if it breaks in a new way.
                        warned.lock().remove(&workload);
                    }
                    if let Err(err) = publisher
                        .report_reader_state(
                            &workload,
                            &pod,
                            "go_heap",
                            state,
                            reason,
                            lidlesseye::core::now_ns(),
                        )
                        .await
                    {
                        tracing::debug!(workload = %workload, %state, "could not report the reader state: {err}");
                    }
                }
            }
        });
    }

    match args.duration {
        Some(duration) => tokio::time::sleep(parse_duration(&duration)?).await,
        None => {
            tokio::signal::ctrl_c().await?;
        }
    }
    let stats = handle.stop_and_stats();
    #[cfg(target_os = "linux")]
    if let Some(netmap) = &mut netmap {
        netmap.stop();
    }
    println!(
        "collected {} cpu / {} off-cpu records in {} flushes",
        stats.cpu_records, stats.offcpu_records, stats.drains
    );
    println!(
        "symbols: {} named frames ({} from DWARF inline info, {} from Go pclntab, {} from ELF symbol tables, {} from JIT maps)",
        stats.symbol_frames,
        stats.symbol_inlined,
        stats.symbol_go,
        stats.symbol_module,
        stats.symbol_jit
    );
    if stats.symbol_module_failures > 0 {
        println!(
            "warning: {} binaries could not be opened (paths only visible inside the target's namespace); their frames stay unnamed",
            stats.symbol_module_failures
        );
    }
    let (dropped_reports, dropped_maps) = publisher.drop_stats();
    if dropped_reports > 0 || dropped_maps > 0 {
        println!(
            "upload queue overflow: {dropped_reports} reports, {dropped_maps} service-map windows dropped"
        );
    }
    let unresolved = stats.symbol_unknown.total();
    if unresolved > 0 {
        // Naming the reason is what makes this actionable rather than alarming.
        println!("symbols: {unresolved} addresses could not be named");
        for (reason, count) in stats.symbol_unknown.entries() {
            if count > 0 {
                println!("  {reason:<18} {count}");
            }
        }
    }
    let lost = stats.symbol_skipped + stats.unattributed + stats.empty_stacks;
    if lost > 0 {
        println!(
            "samples dropped: {} process gone, {} in another PID namespace, {} without a stack",
            stats.symbol_skipped, stats.unattributed, stats.empty_stacks
        );
    }
    // Give the uploader a moment to drain its queue.
    tokio::time::sleep(Duration::from_millis(500)).await;
    drop(publisher);
    uploader.abort();
    Ok(())
}

async fn ingest(args: IngestArgs) -> anyhow::Result<()> {
    lidlesseye::init_tracing("lidlesseye=warn");
    let tenant = lidlesseye::core::TenantId::parse(&args.tenant)?;

    // Read the payloads once; they are either JSON or a binary profile format.
    let mut blobs: Vec<Vec<u8>> = Vec::new();
    if args.files.is_empty() {
        let mut buf = Vec::new();
        std::io::stdin()
            .read_to_end(&mut buf)
            .context("failed to read stdin")?;
        blobs.push(buf);
    } else {
        for file in &args.files {
            blobs.push(
                std::fs::read(file)
                    .with_context(|| format!("failed to read {}", file.display()))?,
            );
        }
    }

    let now = lidlesseye::core::now_ns();
    let format = args.format.to_ascii_lowercase();
    let mut reports = Vec::new();
    for blob in &blobs {
        match format.as_str() {
            "json" => {
                let document =
                    std::str::from_utf8(blob).context("JSON input is not valid UTF-8")?;
                reports.extend(parse_reports(&[document.to_string()])?);
            }
            "pprof" | "protobuf" | "proto" => {
                let opts = lidlesseye::core::PprofOptions {
                    service_name: args.service_name.clone(),
                    profile_type: args.profile_type.clone(),
                    labels: BTreeMap::new(),
                    start_ns: None,
                    end_ns: None,
                };
                reports.extend(lidlesseye::core::decode_pprof(blob, &opts)?);
            }
            "folded" | "collapsed" => {
                let service_name = args.service_name.clone().ok_or_else(|| {
                    anyhow::anyhow!("--service-name is required for folded input")
                })?;
                let text = std::str::from_utf8(blob).context("folded input is not valid UTF-8")?;
                let opts = lidlesseye::core::FoldedOptions {
                    service_name,
                    profile_type: ProfileType::new(
                        args.profile_type
                            .clone()
                            .unwrap_or_else(|| "cpu".to_string()),
                    ),
                    start_ns: now.saturating_sub(10_000_000_000),
                    end_ns: now,
                    labels: BTreeMap::new(),
                };
                reports.push(lidlesseye::core::decode_folded(text, &opts)?);
            }
            other => bail!("unsupported --format `{other}`; expected json, pprof or folded"),
        }
    }
    if reports.is_empty() {
        bail!("no reports found in the input");
    }

    if let Some(dir) = args.data_dir {
        let registry = lidlesseye::core::TenantStore::open(&dir, StoreConfig::new(&dir))
            .context("failed to open the data directory")?;
        let store = registry.open_tenant(&tenant)?;
        let mut count = 0;
        for report in &reports {
            let meta = store.append(report)?;
            println!(
                "wrote {} batch {} ({} samples, ~{} bytes)",
                report.service_name, meta.batch_id, meta.sample_count, meta.bytes
            );
            count += 1;
        }
        println!(
            "imported {count} reports into {} as tenant `{tenant}` (Parquet written)",
            dir.display()
        );
        return Ok(());
    }

    let server = args
        .server
        .ok_or_else(|| anyhow::anyhow!("either --data-dir or --server is required"))?;
    let mut cfg = PublisherConfig::new(server);
    cfg.auth_token = args.auth_token;
    cfg.tenant = Some(tenant.to_string());
    cfg.tenant_header = args.tenant_header.clone();
    let (publisher, uploader) = lidlesseye::publisher::start(cfg)?;
    for report in reports {
        publisher.send_now(report).await?;
    }
    uploader.abort();
    println!("uploaded to {} as tenant `{tenant}`", publisher.endpoint());
    Ok(())
}

fn query(args: QueryArgs) -> anyhow::Result<()> {
    let tenant = lidlesseye::core::TenantId::parse(&args.tenant)?;
    let registry =
        lidlesseye::core::TenantStore::open(&args.data_dir, StoreConfig::new(&args.data_dir))
            .context("failed to open the data directory")?;
    let store = registry.tenant(&tenant).ok_or_else(|| {
        anyhow::anyhow!(
            "tenant `{tenant}` has no data in {}",
            args.data_dir.display()
        )
    })?;
    let now = lidlesseye::core::now_ns();
    let until = match &args.until {
        Some(value) => resolve_time(value, now)?,
        None => now,
    };
    let from = resolve_time(&args.from, until)?;
    if until <= from {
        bail!("--from must be before --until");
    }

    let selector = if let Some(raw) = &args.raw_selector {
        Selector::parse(raw)?
    } else if let Some(service) = &args.service {
        Selector::service(service)
    } else {
        Selector::default()
    };

    let opts = QueryOptions::new(
        ProfileType::new(&args.profile_type),
        from,
        until,
        selector.clone(),
    )
    .with_group_by(args.group_by.clone());

    if args.tree || !args.top {
        let flamegraph = lidlesseye::core::flamegraph(&store, &opts)?;
        if flamegraph.is_empty() {
            println!("no samples in the selected range");
            return Ok(());
        }
        println!(
            "{} profile, total {}, {} nodes\n",
            args.profile_type,
            format_value(flamegraph.total, &flamegraph.unit),
            flamegraph.names.len()
        );
        for root in flamegraph.to_tree() {
            print_tree(&root, 0, flamegraph.total, args.min_percent);
        }
        return Ok(());
    }

    let result = lidlesseye::core::top(&store, &opts, args.limit)?;
    if result.items.is_empty() {
        println!("no samples in the selected range");
        return Ok(());
    }
    let total = result.total_value.max(1);
    println!("{:<44} {:>12} {:>12}  MODULE", "FUNCTION", "SELF", "TOTAL");
    for row in result.items {
        let name = truncate(&row.name, 44);
        println!(
            "{:<44} {:>12} {:>12}  {}",
            name,
            format_value(row.self_value, "nanoseconds"),
            format_value(row.total_value, "nanoseconds"),
            truncate(&row.module, 60)
        );
    }
    println!("\ntotal: {}", format_value(total, "nanoseconds"));
    Ok(())
}

async fn flush(args: FlushArgs) -> anyhow::Result<()> {
    let id = lidlesseye::core::TenantId::parse(&args.tenant)?;
    let url = format!("{}/api/v1/flush", args.server.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .context("failed to build the HTTP client")?;
    let mut request = client.post(&url).header(&args.tenant_header, id.as_str());
    if let Some(token) = &args.auth_token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .with_context(|| format!("failed to reach {url}; is the server running?"))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!("flush failed with HTTP {status}: {body}");
    }
    let value: serde_json::Value = serde_json::from_str(&body)
        .with_context(|| format!("flush returned invalid JSON: {body}"))?;
    println!(
        "compacted tenant `{}`: merged {} files into {}, reclaimed {} bytes",
        value["files_merged"].as_u64().unwrap_or(0),
        value["files_written"].as_u64().unwrap_or(0),
        value["bytes_reclaimed"].as_u64().unwrap_or(0),
        id
    );
    Ok(())
}

fn fsck(args: FsckArgs) -> anyhow::Result<()> {
    let registry =
        lidlesseye::core::TenantStore::open(&args.data_dir, StoreConfig::new(&args.data_dir))
            .context("failed to open the data directory")?;
    let only = match &args.tenant {
        Some(raw) => Some(lidlesseye::core::TenantId::parse(raw)?),
        None => None,
    };
    let results: Vec<_> = registry
        .fsck()
        .into_iter()
        .filter(|(tenant, _, _)| only.as_ref().is_none_or(|want| want == tenant))
        .collect();
    let mut failures = 0;
    let mut repair_failures = 0;
    let mut bytes = 0u64;
    for (tenant, path, result) in &results {
        match result {
            Ok(()) => {
                if let Ok(meta) = std::fs::metadata(path) {
                    bytes += meta.len();
                }
            }
            Err(err) => {
                failures += 1;
                eprintln!("FAIL [{tenant}] {}: {err}", path.display());
                if args.fix {
                    // A tenant is one database file. Deleting it would drop all
                    // of the tenant's good data, so repair by removing the
                    // dangling rows instead.
                    match registry.tenant(tenant).map(|store| store.repair()) {
                        Some(Ok(rows)) => eprintln!("  removed {rows} dangling rows"),
                        Some(Err(err)) => {
                            repair_failures += 1;
                            eprintln!("  repair failed: {err}");
                        }
                        None => {
                            repair_failures += 1;
                            eprintln!("  tenant could not be opened; no repair applied");
                        }
                    }
                }
            }
        }
    }
    println!(
        "checked {} databases ({}), {failures} inconsistent",
        results.len(),
        human_bytes(bytes)
    );
    if failures > 0 && !args.fix {
        bail!("{failures} databases are inconsistent; re-run with --fix to drop dangling rows");
    }
    if repair_failures > 0 {
        bail!("{repair_failures} databases could not be repaired");
    }
    Ok(())
}

fn parse_reports(documents: &[String]) -> anyhow::Result<Vec<lidlesseye::core::Report>> {
    let mut reports = Vec::new();
    for document in documents {
        let value: serde_json::Value =
            serde_json::from_str(document).context("input is not valid JSON")?;
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    reports.push(serde_json::from_value(item)?);
                }
            }
            serde_json::Value::Object(mut map) => {
                if let Some(serde_json::Value::Array(items)) = map.remove("reports") {
                    for item in items {
                        reports.push(serde_json::from_value(item)?);
                    }
                } else {
                    reports.push(serde_json::from_value(serde_json::Value::Object(map))?);
                }
            }
            _ => bail!("expected a report object or an array of reports"),
        }
    }
    Ok(reports)
}

fn print_tree(node: &lidlesseye::core::TreeNode, depth: usize, total: i64, min_percent: f64) {
    let percent = if total > 0 {
        node.value as f64 * 100.0 / total as f64
    } else {
        0.0
    };
    if percent < min_percent && depth > 0 {
        return;
    }
    let indent = "  ".repeat(depth);
    println!(
        "{indent}{} {} ({:.1}%)",
        truncate(&node.name, 60),
        format_value(node.value, "nanoseconds"),
        percent
    );
    let mut children: Vec<&lidlesseye::core::TreeNode> = node.children.iter().collect();
    children.sort_by_key(|c| std::cmp::Reverse(c.value));
    for child in children {
        print_tree(child, depth + 1, total, min_percent);
    }
}

fn format_value(value: i64, unit: &str) -> String {
    match unit {
        "bytes" => human_bytes(value.max(0) as u64),
        "count" => format!("{value}"),
        _ => {
            let nanos = value as f64;
            if nanos >= 1e9 {
                format!("{:.2}s", nanos / 1e9)
            } else if nanos >= 1e6 {
                format!("{:.1}ms", nanos / 1e6)
            } else if nanos >= 1e3 {
                format!("{:.1}µs", nanos / 1e3)
            } else {
                // Sub-microsecond values are normal for a 99 Hz sampler, and
                // rounding them to `0µs` would read as "no time at all".
                format!("{:.0}ns", nanos)
            }
        }
    }
}

fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn truncate(input: &str, max: usize) -> String {
    if input.chars().count() <= max {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max.saturating_sub(3)).collect();
    // ASCII ellipsis: the terminal width counts characters, and a three-byte
    // ellipsis would still be one column.
    out.push_str("...");
    out
}

fn parse_label(input: &str) -> Result<(String, String), String> {
    let (key, value) = input
        .split_once('=')
        .ok_or_else(|| format!("expected key=value, got `{input}`"))?;
    if key.trim().is_empty() {
        return Err("label key is empty".to_string());
    }
    Ok((key.trim().to_string(), value.trim().to_string()))
}

/// `--tenant-token <token>=<tenant>`; the tenant is validated here so a typo
/// fails at startup rather than on the first request.
fn parse_tenant_token(input: &str) -> Result<(String, String), String> {
    let (token, tenant) = input
        .split_once('=')
        .ok_or_else(|| format!("expected token=tenant, got `{input}`"))?;
    if token.trim().is_empty() {
        return Err("token is empty".to_string());
    }
    lidlesseye::core::TenantId::parse(tenant).map_err(|err| err.to_string())?;
    Ok((token.trim().to_string(), tenant.trim().to_string()))
}

/// `--tenant-limit <tenant>:<field>=<value>`.
///
/// Split into three parts here so a typo (`retentoin`) fails at startup with a
/// message naming the field, rather than being silently ignored.
fn parse_tenant_limit(input: &str) -> Result<(String, String, String), String> {
    let (tenant, rest) = input
        .split_once(':')
        .ok_or_else(|| format!("expected <tenant>:<field>=<value>, got `{input}`"))?;
    let (field, value) = rest
        .split_once('=')
        .ok_or_else(|| format!("expected <field>=<value> after the tenant, got `{rest}`"))?;
    let tenant = tenant.trim();
    let field = field.trim().to_ascii_lowercase().replace('-', "_");
    let value = value.trim();
    if tenant.is_empty() || value.is_empty() {
        return Err(format!("`{input}` has an empty tenant or value"));
    }
    match field.as_str() {
        "retention" | "max_disk" | "max_series" => {}
        other => {
            return Err(format!(
                "unknown tenant limit `{other}`; expected `retention`, `max_disk` or `max_series`"
            ));
        }
    }
    Ok((tenant.to_string(), field, value.to_string()))
}

/// Fold the repeated `--tenant-limit` flags into one `TenantLimits` per tenant.
fn assemble_tenant_limits(
    raw: &[(String, String, String)],
) -> anyhow::Result<std::collections::BTreeMap<String, lidlesseye::core::TenantLimits>> {
    let mut out: std::collections::BTreeMap<String, lidlesseye::core::TenantLimits> =
        std::collections::BTreeMap::new();
    for (tenant, field, value) in raw {
        let id = lidlesseye::core::TenantId::parse(tenant)?;
        let entry = out.entry(id.to_string()).or_default();
        match field.as_str() {
            "retention" => {
                entry.retention_ns = parse_optional_duration(value)?.map(|d| d.as_nanos() as u64);
            }
            "max_disk" => entry.max_disk_bytes = parse_optional_bytes(value)?,
            "max_series" => {
                entry.max_series = if value == "0" {
                    None
                } else {
                    Some(value.parse::<usize>().with_context(|| {
                        format!("invalid max_series `{value}` (expected a whole number)")
                    })?)
                };
            }
            _ => unreachable!("validated by parse_tenant_limit"),
        }
    }
    Ok(out)
}

fn parse_duration(input: &str) -> anyhow::Result<Duration> {
    let nanos = lidlesseye::core::parse_duration_ns(input)
        .map_err(|err| anyhow::anyhow!("invalid duration `{input}`: {err}"))?;
    Ok(Duration::from_nanos(nanos))
}

fn parse_optional_duration(input: &str) -> anyhow::Result<Option<Duration>> {
    if input.trim() == "0" {
        return Ok(None);
    }
    Ok(Some(parse_duration(input)?))
}

fn parse_optional_bytes(input: &str) -> anyhow::Result<Option<u64>> {
    let input = input.trim();
    if input == "0" {
        return Ok(None);
    }
    let split = input
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(input.len());
    let (number, unit) = input.split_at(split);
    let value: f64 = number
        .parse()
        .with_context(|| format!("invalid size `{input}`"))?;
    let multiplier: f64 = match unit.trim().to_ascii_lowercase().as_str() {
        "b" | "" => 1.0,
        "kb" => 1e3,
        "mb" => 1e6,
        "gb" => 1e9,
        "tb" => 1e12,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        other => bail!("unknown size unit `{other}`"),
    };
    Ok(Some((value * multiplier) as u64))
}

fn resolve_time(input: &str, now: u64) -> anyhow::Result<u64> {
    let input = input.trim();
    if input.eq_ignore_ascii_case("now") {
        return Ok(now);
    }
    if let Some(rest) = input.strip_prefix("now-") {
        let delta = lidlesseye::core::parse_duration_ns(rest)?;
        return Ok(now.saturating_sub(delta));
    }
    if input.chars().all(|c| c.is_ascii_digit()) && input.len() <= 10 {
        // Bare durations like `30` are seconds in the past, matching the
        // `--from 1h` shorthand.
        let secs: u64 = input.parse()?;
        return Ok(now.saturating_sub(secs * 1_000_000_000));
    }
    if input.ends_with(|c: char| c.is_ascii_alphabetic())
        && input.chars().any(|c| c.is_ascii_digit())
    {
        let delta = lidlesseye::core::parse_duration_ns(input)?;
        return Ok(now.saturating_sub(delta));
    }
    lidlesseye::server::parse_timestamp(input, now)
        .map_err(|err| anyhow::anyhow!("invalid timestamp `{input}`: {err}"))
}

#[cfg(target_os = "linux")]
mod process_memory;
