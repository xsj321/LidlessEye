# Deployment

Three shapes, from simplest to most production-like.

## 1. One binary, one host

```bash
sudo ./lidlesseye serve \
  --agent \
  --data-dir /var/lib/lidlesseye \
  --listen 0.0.0.0:4040 \
  --retention 7d \
  --max-disk 50GB \
  --frequency 99
```

This profiles *every* process on the machine and serves the dashboard from the
same process. Good for a dev box, a single VM, or "I want to know what this
server is doing right now".

Requirements:

| Requirement | Why | Check |
| --- | --- | --- |
| Linux ≥ 5.5 with BTF | the object reads `task_struct` through CO-RE relocations, which the loader resolves from the kernel's own BTF, and needs `bpf_probe_read_kernel` | `ls /sys/kernel/btf/vmlinux` |
| root, or `CAP_BPF`+`CAP_PERFMON`+`CAP_SYS_ADMIN` | loading programs, `BPF_MAP_TYPE_STACK_TRACE` | `id -u` |
| `perf_event_paranoid ≤ 2` | the on-CPU sampler opens a perf event per CPU | `cat /proc/sys/kernel/perf_event_paranoid` |
| `clang` (build time only) | compiles `profile.bpf.c`; a prebuilt object is committed as a fallback | `clang --version` |

If attaching a kprobe fails the collector logs a warning and keeps profiling
on-CPU; `lidlesseye serve --agent --no-offcpu` skips it deliberately.

## 2. Server + agents

The clean split for more than one machine:

```bash
# storage and query box
lidlesseye serve --data-dir /var/lib/lidlesseye --listen 0.0.0.0:4040 --retention 7d

# every node you want to profile
sudo lidlesseye collect --server http://storage:4040 --frequency 99 --flush 10s \
     --label env=prod --label region=eu-west
```

`collect` symbolizes locally and pushes `POST /ingest` every `--flush` seconds
(default 10s), with exponential backoff on failure. Before it starts sampling it
polls `/api/v1/health` for up to 60s, because a fresh install schedules the
agent DaemonSet before the server's Service has endpoints. Nothing is spooled to
disk: if the server is unreachable the batch is retried, then dropped, so a long
outage loses data rather than filling the node's disk.

Labels worth setting: `env`, `region`, `cluster`, `node`. The `node` label
defaults to the machine's hostname; inside a pod that is the pod name, which
changes on every rollout, so the Helm chart passes `spec.nodeName` as
`LIDLESSEYE_NODE_NAME` and the agent prefers it.

### What the agent profiles

The DaemonSet runs with `hostPID: true`, which is what makes it a *node*
profiler rather than a profiler of its own pod. Every task on the node is
sampled, and each sample is named with the pid that the agent's `/proc` can
resolve — the number the kernel keeps for the agent's own PID namespace, not the
one from the initial namespace (see
[PID namespaces](architecture.md#pid-namespaces)). A pod in another namespace
therefore shows up under its own process, cgroup and labels, and nothing is
silently attributed to lookalike pids.

Two consequences worth knowing:

- `unattributed` in the collector log counts samples of tasks that are *outside*
  the agent's namespace tree. On a node it is ~0; anything larger means the
  agent lost `hostPID` (or runs in a nested namespace of its own, as a
  kind-in-Docker node does — there a few kernel-thread samples are expected).
- Kubernetes labels come from each process's cgroup: `k8s_pod_uid`,
  `k8s_qos_class` and `k8s_container`. They identify *where* a stack was
  sampled without talking to the API server, which is why the set stops at the
  UID — pod and namespace names are not in the cgroup path.

### Naming series after the pod

A cgroup path says `pod 8f1c2e64-…`, which is precise and unreadable. When the
agent can reach the API server it also fills in what that UID *is*:

| Label | Example | Where it comes from |
| --- | --- | --- |
| `k8s_namespace` | `payments` | pod metadata |
| `k8s_pod` | `checkout-7d9f8b6c4-mn2xk` | pod metadata |
| `k8s_workload` | `checkout` | owner workload; the ReplicaSet's `pod-template-hash` is stripped so a rollout does not rename the service. A CronJob's pods are owned by a per-run Job, whose own `CronJob` ownerReference names the workload, so every run collapses into the CronJob |
| `k8s_workload_kind` | `Deployment` | `ReplicaSet` whose hash was stripped, otherwise the owner kind; a pod owned by a CronJob's Job reports `CronJob` |

The series name becomes the service instead of the binary: `app.kubernetes.io/name`
if the pod has it, else `app` / `k8s-app`, else the workload name. A pod that
runs `bash` in a Deployment called `cluster-spin` is therefore `cluster-spin`,
with `process_name=bash` kept as a label so the binary stays addressable.
`--service-name` still wins over all of it, and `--no-k8s-pod-metadata` turns the
lookup off entirely (the `k8s_*` cgroup labels stay).

Two kinds of pod stay under their process name, both deliberately. A *static*
pod — the control plane: `etcd`, `kube-apiserver`, `kube-scheduler` — is named in
its cgroup by a 32-character hash that the API never returns, so there is no UID
to look up; its process name is the name you would have chosen anyway. A pod
that has no owner (created directly, without a Deployment) has no workload
either, though it still gets `k8s_namespace` and `k8s_pod`.

The lookup is a `list pods` with a `spec.nodeName` field selector, plus a
cluster-wide `list jobs` that maps each CronJob run's Job back to the CronJob
that owns it (a standalone Job keeps its own name), refreshed every
`--k8s-pod-refresh` (30s by default). Pods are stored against their UID from
the moment they are sampled; only the *name* waits up to one interval, so a
short-lived pod can stay unnamed without losing its samples. The Helm chart
creates the `ClusterRole`/`ClusterRoleBinding` that allows exactly that
(`agent.podMetadata.createRBAC`: `list` on `pods` and `jobs`); grant those
yourself and set it to `false` if your cluster already provides them. If Jobs
cannot be listed the agent keeps grouping CronJob pods by their Job run.

Outside a cluster nothing is attempted: `KUBERNETES_SERVICE_HOST` **and** a
mounted service account are both required, so a host install, a plain container
and a CI runner keep naming series after the process.

### Encrypted request detail

The service map reads a client's `Host:` header and the text of a MySQL or
PostgreSQL statement from the first bytes of a write. The Agent enables TLS
uprobes by default for compatible libraries. To disable them in Helm:

```bash
helm upgrade lidlesseye deploy/helm/lidlesseye \
  --reuse-values --set agent.sslUprobe=false
```

For a standalone Agent, set `LIDLESSEYE_TLS=0` or the legacy alias
`LIDLESSEYE_SSL_UPROBE=0`. If both are set, `LIDLESSEYE_TLS` takes precedence.
The chart renders `LIDLESSEYE_SSL_UPROBE` as `1` or `0` so an explicit
`agent.sslUprobe=false` also remains effective during an upgrade.

The TLS subsystem scans `/proc` for processes that
map a TLS library or carry one statically, inspects the ELF images (SONAME,
Build ID, symbols, version definitions) and attaches the validated probe
profile only to the images that export the full API the profile needs.
Profiles exist for:

- **OpenSSL-compatible**: OpenSSL, BoringSSL and AWS-LC (`SSL_write`,
  `SSL_write_ex`, `SSL_read`, `SSL_read_ex`), LibreSSL (`SSL_write`,
  `SSL_read`); `SSL_set_fd` / `SSL_free` provide socket correlation.
- **GnuTLS**: `gnutls_record_send` / `gnutls_record_recv`;
  `gnutls_transport_set_int` / `gnutls_deinit` provide best-effort
  correlation when the optional symbol is exported.
- **NSS/NSPR**: `PR_Write` / `PR_Read`.
- **wolfSSL**: `wolfSSL_write` / `wolfSSL_read`; `wolfSSL_set_fd` /
  `wolfSSL_free` provide socket correlation.
- **mbedTLS**: `mbedtls_ssl_write` / `mbedtls_ssl_read`.

OpenSSL has been exercised end to end. The native Go TLS and rustls
verification is described below. The remaining library adapters follow their
documented public ABIs and record attach failures in the agent diagnostics.
NSS and mbedTLS take their transport through callbacks, not a descriptor
setter, so their events carry `fd == -1` and are not merged into a TCP flow.
Probes are attached per process (`OneProcess`) and detached when the process
exits or the library is unloaded. The C library profiles use entry and return
probes to bound partial reads and writes by the actual return value. Events are
correlated to TCP flows through `/proc/<pid>/fd` and `/proc/<pid>/net/tcp{,6}`
and fed to the same protocol parser as plaintext traffic; TLS ciphertext is
never parsed as application data. At most 24 probe links are attached to one
process.

Discovery reports BoringSSL, LibreSSL, Go TLS, Rustls, GnuTLS, NSS, wolfSSL,
mbedTLS and AWS-LC. The native Go TLS and rustls profiles match the executable's
architecture and writer symbols. They do not validate the Go toolchain
version, the rustls crate version or the Rust compiler version. On x86_64,
outbound sampling requires an executed `crypto/tls.(*Conn).Write` or
`Writer::write` symbol with the expected calling convention. Stripping and
inlining can remove those symbols. Flow association requires exactly one
connected TCP socket in the process. If the process has several connections
and its client pod is known, SQL Insights keeps the observed statement and
shows the database endpoint as unknown. This does not create a service-map edge.
On Linux amd64, Go 1.24.3 and rustls 0.23.49 built with rustc 1.98.1 have been
verified against PostgreSQL over TLS 1.3 in Kubernetes pods with separate PID
namespaces. Compatibility across other toolchain versions remains unverified.

Check the agent startup log for
`TLS plaintext capture started` and query SQL for a window that includes fresh
traffic. Sampling adds work to eligible TLS calls.
Further controls:
`LIDLESSEYE_TLS_MAX_PAYLOAD` (1–2048 bytes, default 2048) and
`LIDLESSEYE_TLS_SAMPLE_RATE` (0–1, default 1.0). Credentials, cookies and SQL
parameters are redacted before parsing and plaintext payloads are not persisted.
Java's JSSE and HTTP/2's compressed headers contribute no host either way.

### Agent diagnostics

Open **Debug** in the dashboard to see the most recent report from each Agent
for the selected tenant. It shows CPU perf events, kernel probes, network
payload buffers and TLS uprobe coverage by runtime, including attachment
errors. An Agent that has not reported for 90 seconds is marked stale.
Reports are kept in memory by the active server for up to one hour. Older
Agents and Pods that have never started do not send diagnostics.

For x86_64 Go binaries built with `-ldflags="-s -w"`, TLS discovery can use
the retained Go function table to locate `crypto/tls.(*Conn).Write`.

### Agent memory

CPU and off-CPU symbolization can cause short RSS peaks when the agent opens
large ELF and DWARF tables. The fallback module cache has a byte budget.
If process RSS reaches the symbolizer's memory threshold, the collector
releases its DWARF cache and resolves new addresses using ELF symbols and
the existing Go and JIT fallbacks. Frames already resolved stay available.
New frames collected during memory pressure may have fewer inline calls or
source locations. The profiler resumes loading DWARF after RSS recovers.
Go heap target discovery and static TLS discovery borrow ELF tables from
the running executable, so inventory scans avoid copying large binaries
into the agent's anonymous memory.

Use the agent container's `memory.peak` and `memory.events` together with
the node's workload mix when sizing `agent.resources.limits.memory`.
Process RSS excludes kernel allocations such as eBPF maps and perf buffers.

### Authentication

```bash
export LIDLESSEYE_AUTH_TOKEN=$(head -c 32 /dev/urandom | base64)
lidlesseye serve ...          # honours the env var
lidlesseye collect ...        # and so does the agent
```

The token is compared in constant time and applies to ingest and queries; the
dashboard prompts for it (it is kept in `localStorage`).

### Storage sizing

A CPU profile of a busy 32-core node at 99 Hz produces roughly
`100-300 KiB` per report after symbolization, i.e. a few hundred MiB per node
per day. 10 nodes for 7 days fits comfortably in 20-40 GiB.

Neither canonical storage mode writes a persistent DuckDB file, WAL, or memory
hot table. DuckDB exists only inside the server process as the query engine for
Parquet files on the PVC (`disk`) or in S3 (`s3`). The durable dataset is the
per-tenant manifest plus Parquet files.

- Every ingest writes Parquet files and publishes the manifest before it
  returns, so acknowledged data survives a pod kill. `lidlesseye ingest
  --data-dir` has the same guarantee.
- Files are partitioned by the **data's** timestamps; backfills and delayed
  reports retain their real times. Retention removes files by `max_ns`.
  `--max-disk 40GB` is a hard cap: oldest committed files are removed first,
  which can discard data earlier than the retention window.
- Compaction merges small files, including the active hour, and swaps manifest
  entries. S3 upload and compaction use separate in-memory DuckDB connections,
  so a long merge or upload does not hold the connection that serves
  queries/ingest. Queued uploads drained during a backlog share one transaction
  and one manifest publish.
- The PVC is still required in both modes: `disk` keeps the archive there and
  `s3` keeps the local manifest snapshot and spill files.
- The chart keeps `replicaCount: 1` and `Recreate`: a single writer avoids two
  servers racing on the same tenant's manifest during a rollout.

Upgrade from releases that used `lidlesseye.duckdb` is automatic: on first open
the server exports every table into Parquet files, verifies the row counts, and
renames the old file to `lidlesseye.duckdb.migrated-*` instead of deleting it.
Legacy mode values (`duckdb`, `parquet`) are accepted with a warning and mapped
to `disk` / `s3` so old Helm values do not start an empty store. Manifests
rendered by a pre-0.5.0 chart may still pass `--flush-interval` (or
`--parquet-local-ttl`); 0.5.2 accepts both as deprecated no-ops with a warning
so an image-only upgrade starts, and upgrading the chart removes them. Keep the
old PVC/backup until the first full retention cycle has passed.

### Canary and rollback

The storage upgrade is one-way for a data volume: once the legacy DuckDB file
has been exported, an older server cannot read the new Parquet-only layout.
Rollback therefore means restoring the pre-upgrade PVC snapshot, not just
redeploying the old image.

1. Snapshot the PVC (or take a DuckDB-consistent backup with the server
   stopped) and record `GET /api/v1/stats` for each tenant before the upgrade.
2. Canary on a copied volume first. Start the new image with the chart's
   `replicaCount: 1` / `Recreate` defaults, then watch the first-open logs for
   the legacy export and `store ready`.
3. Confirm the totals and flamegraph for the same windows still match, and that
   the migrated marker file plus `tenants/default/manifest.json` and
   `tenants/default/parquet/<table>/` exist. A second restart must not create
   another migrated file.
4. Check `/api/v1/stats` and `/metrics` for `lidlesseye_parquet_files_pruned_total`.
   `POST /api/v1/flush` now runs a compaction pass; it is not needed for
   durability because every acknowledged ingest is already committed.
5. Roll back by stopping the new server, restoring the pre-upgrade snapshot and
   redeploying the old image. Do not point the old image at a migrated volume.

```bash
# disk mode (default): local Parquet + manifest
lidlesseye serve --storage-mode=disk \
  --retention=7d --max-disk=50GB
```

### S3 mode

For longer-lived datasets, use `s3`: each ingest writes Parquet locally,
uploads the objects and verifies them, then publishes the remote manifest. A
local manifest snapshot is kept for startup and reads; no DuckDB database is
persisted.

```bash
lidlesseye serve --storage-mode=s3 \
  --s3-bucket=profiles --s3-prefix=lidlesseye \
  --s3-endpoint=s3.example.com:9000 --s3-use-ssl=false \
  --s3-url-style=path
# credentials: LIDLESSEYE_S3_ACCESS_KEY / LIDLESSEYE_S3_SECRET_KEY
```

```bash
helm install lidlesseye deploy/helm/lidlesseye \
  --namespace observability --create-namespace \
  --set server.storage.mode=s3 \
  --set server.storage.s3.bucket=profiles \
  --set server.storage.s3.endpoint=s3.example.com:9000 \
  --set server.storage.s3.useSSL=false \
  --set server.storage.s3.existingSecret=lidlesseye-s3
```

Relevant values under `server.storage`:

| Value | Default | Meaning |
| --- | --- | --- |
| `mode` | `disk` | `disk` (local Parquet) or `s3` (Parquet in S3) |
| `s3.bucket` | `""` | bucket name (required in `s3` mode) |
| `s3.prefix` | `lidlesseye` | key prefix; the tenant id is appended per tenant |
| `s3.endpoint` | `""` | `host:port`; empty uses the AWS default endpoint |
| `s3.region` / `s3.useSSL` / `s3.urlStyle` | `us-east-1` / `true` / `path` | httpfs connection settings |
| `s3.existingSecret` | `""` | pre-created secret with `access-key` / `secret-key` |

DuckDB's httpfs writes Parquet objects with the multipart upload API; the
manifest is also written through httpfs and verified by reading it back. An
S3-compatible endpoint must implement `CreateMultipartUpload`, `UploadPart`,
`CompleteMultipartUpload`, `GetObject`, `ListObjectsV2`, and `DeleteObject`.
The server retries signed S3 `DELETE` calls for retired objects and reconciles
orphans at startup. If S3 is unavailable, ingest fails with 503 rather than
acknowledging uncommitted data.

Configure bucket lifecycle/retention outside the chart for spill and backup
policy; the server itself only removes objects it has verified are superseded
or unreferenced.

## 3. Kubernetes

```bash
helm install lidlesseye deploy/helm/lidlesseye \
  --namespace observability --create-namespace \
  --set server.persistence.size=100Gi \
  --set server.auth.enabled=true \
  --set server.metrics.serviceMonitor.enabled=true
```

What the chart creates:

| Object | Purpose |
| --- | --- |
| `Deployment` (1 replica, `Recreate` strategy) | server: storage, API, dashboard |
| `PersistentVolumeClaim` | the data directory (or `persistence.enabled=false` for `emptyDir`) |
| `Service` (`ClusterIP`) | API + UI on port 4040 |
| `DaemonSet` | one agent per node, `hostPID: true`, `privileged: true` |
| `Secret` (when auth is on) | the bearer token, shared by server and agents |
| `ServiceMonitor` (optional) | scrapes `/metrics` |
| `ServiceAccount` | shared by both workloads |

### Where the image comes from

The chart points at **Docker Hub** by default — `docker.io/xsj321/lidlesseye` —
and leaves `image.tag` empty, which the template resolves to `appVersion`. A
released chart therefore installs the image built from that same version, not
whatever tag the last person happened to set.

```bash
docker pull docker.io/xsj321/lidlesseye:0.5.5
# the same manifest, copied by digest rather than rebuilt:
docker pull ghcr.io/xsj321/lidlesseye:0.5.5
```

Both names come out of one build: the release workflow pushes the image to GHCR
and copies the manifest to Docker Hub, so the digests match and a pin in a values
file means the same bytes whichever registry a cluster can reach. For a
maintainer, Docker Hub publishing needs `DOCKERHUB_USERNAME` and
`DOCKERHUB_TOKEN` as repository secrets; without them the workflow warns and
publishes to GHCR only.

The tag the chart asks for is the version **without** the `v` (`0.5.5`, not
`v0.5.5`), because that is what `appVersion` holds. Publishing is only half of a
release: after a tag push, check that tag exists in both registries, since a
missing one is an `ImagePullBackOff` on a fresh install rather than a warning
anywhere:

```bash
docker buildx imagetools inspect docker.io/xsj321/lidlesseye:0.5.5
docker buildx imagetools inspect ghcr.io/xsj321/lidlesseye:0.5.5
```

Point a cluster at the mirror, or at a private copy, with two values:

```bash
helm install lidlesseye deploy/helm/lidlesseye \
  --set image.repository=ghcr.io/xsj321/lidlesseye \
  --set image.tag=0.5.5
```

### Local clusters (Docker Desktop, kind, minikube)

There is no registry to push to, so build the image locally and give every
build a **distinct tag**. A cluster caches the image by tag at pod creation, and
`imagePullPolicy: IfNotPresent` will happily keep running the previous build:

```bash
docker build -f deploy/docker/Dockerfile -t docker.io/xsj321/lidlesseye:0.5.5-dev1 .
helm install lidlesseye deploy/helm/lidlesseye -n lidlesseye --create-namespace \
  --set image.tag=0.5.5-dev1 \
  --set server.persistence.size=5Gi
```

Reach the dashboard with `kubectl -n lidlesseye port-forward svc/lidlesseye 4040:4040`.
`NodePort` and `LoadBalancer` services are not reliably exposed on the host by
these distributions, so port-forward is the dependable option.

### Clusters that cannot pull from a registry

An air-gapped cluster, a node behind a proxy that only allows `GET`, or a tag
whose push was rejected all end the same way: `ImagePullBackOff`. The image has
to be moved as a file. `scripts/push-image.sh` is the check that catches this
before the cluster does — it verifies the tag with a manifest lookup after
pushing, because `docker push` exits 0 on some transport failures and a progress
line is not a verdict:

```bash
scripts/push-image.sh xsj321/lidlesseye:0.5.5 --save /tmp/lidlesseye.tar
```

Then, on the node (or on a machine that can reach the nodes):

```bash
# containerd, the runtime of every distribution since 1.24
ctr -n k8s.io images import /tmp/lidlesseye.tar

# CRI-based node, no shell into containerd's namespace
crictl pull docker.io/xsj321/lidlesseye:0.5.5   # only if a registry is reachable
crictl images | grep lidlesseye

# kind: the tar goes through the host daemon, kind copies it into every node
kind load image-archive /tmp/lidlesseye.tar --name my-cluster

# k3s: its own containerd namespace and its own importer
k3s ctr images import /tmp/lidlesseye.tar

# Docker Desktop shares its image store with the built-in cluster,
# so `docker load` is enough there
docker load -i /tmp/lidlesseye.tar
```

`ctr images import` and `kind load` keep the tag from the tar, so the chart's
`image.tag` has to match the tag inside it — check with
`ctr -n k8s.io images ls | grep lidlesseye` and pass the same value to Helm. A
namespace mismatch is the usual reason an import "works" and the pod still
fails: `ctr -n k8s.io` is what kubelet reads, `ctr -n default` is what a bare
`ctr images import` writes.

One trap specific to publishing from Docker Desktop: the CLI and the daemon have
**separate** proxy settings. `docker manifest inspect`, `docker login` and
`docker search` run client-side and use `https_proxy`, while `docker push`,
`docker pull` and kubelet use the daemon's own proxy. On a network where only
one of the two reaches the registry, a push can succeed while `manifest inspect`
insists the tag does not exist. `scripts/push-image.sh` therefore verifies with
`docker pull`, which goes through the daemon — the same path a node takes.

Pin the image in the cluster by digest when the registry is unreliable
(`--set image.digest=sha256:...` is not supported yet, so the tag is the handle):
`docker images --digests` on the importing machine and the pod's
`status.containerStatuses[].imageID` both print it, and comparing the two is the
quickest way to prove the node is running the build you think it is.

For a private registry, the chart already supports both halves:

```bash
helm upgrade lidlesseye deploy/helm/lidlesseye -n lidlesseye --reuse-values \
  --set image.repository=harbor.example.com/observability/lidlesseye \
  --set image.tag=0.5.5 \
  --set-json 'imagePullSecrets=[{"name":"harbor-creds"}]'
```

### Privileges the agent needs

The DaemonSet is privileged on purpose: `CAP_BPF`/`CAP_PERFMON` to load
programs, `CAP_SYS_ADMIN` for `BPF_MAP_TYPE_STACK_TRACE` and
`BPF_F_USER_STACK`, and `hostPID` so `/proc/<pid>/maps` actually describes the
processes being sampled. A namespace with the `restricted` Pod Security
Standard label will reject the DaemonSet; label the namespace
`pod-security.kubernetes.io/enforce=privileged` or install the agent separately.

The server needs none of this — run it unprivileged, on a node pool with a real
disk. The exception is `server.profiling.enabled`, which makes the server sample
its own node; the chart then adds `hostPID`, a privileged container and the
debugfs mount to that pod, because the BPF programs cannot load without them.

### Tenants

Agents write to `agent.tenant` (default `default`). If `server.tenants.allowed`
is non-empty, that tenant has to be in the list or the server rejects every
upload with `403`. Agents and the dashboard always send the header alias
`X-Tenant-Id`, never the configured `server.tenants.header`, so renaming the
header for a gateway in front of the server cannot divert their traffic.

### Multi-node without `hostPID`?

Not supported yet. Without the host PID namespace the agent only sees its own
container's `/proc`, and every stack would symbolize as `[unknown]`.

### Taints

The agent tolerates every `NoSchedule` taint by default so that it also covers
control-plane and dedicated nodes. Remove the toleration if you only want
profiles from "normal" nodes:

```yaml
agent:
  tolerations: []
```

## Verifying an image or a chart before shipping it

Two scripts check the artefacts rather than the source tree. Both need only
Docker, so they work on a laptop that has no Rust toolchain:

```bash
./scripts/deploy-smoke.sh     # build deploy/docker/Dockerfile, run it, exercise the API
./scripts/ui-smoke.sh         # drive the dashboard in Chromium
helm lint deploy/helm/lidlesseye
helm template demo deploy/helm/lidlesseye -f my-values.yaml
```

`deploy-smoke.sh` is the one that catches packaging mistakes: a release build
that dropped the embedded dashboard, an image whose data directory is not
writable, an ingest path that only fails outside `cargo test`. It asserts the
health endpoint, the embedded assets, a real ingest, the flamegraph total,
tenant isolation, the diff endpoint, and that `/metrics` carries no tenant ids.

## Choosing parameters

| Flag | Default | Notes |
| --- | --- | --- |
| `--frequency` | 99 | samples per second per CPU. 99 is plenty for flamegraphs; 999 gives finer detail at ~10x the samples and proportional storage |
| `--flush` | 10s | how often the kernel maps are drained. Shorter = fresher data, more batches (one transaction per batch) |
| `--no-cpu` / `--no-offcpu` | both on | off-CPU needs kprobes; disable it on locked-down kernels |
| `--alloc` | native heap profiling **off** | the allocator uprobes; off by default because they fire on every `malloc` of every glibc process on the node (~79 µs per allocation measured against 2.6 µs without). Turn on for a deliberate heap investigation |
| `--no-heap` | Go heap reader on | reads `runtime.mbuckets` through `/proc/<pid>/mem`; needs no probe, cheap enough to leave on |
| `--heap-objects` | off | also report `alloc_objects` and `inuse_objects`; doubles the series count per stack |
| `--service-name` | process name | set it to aggregate a node under one service; the process name stays as a `process_name` label |
| `--max-disk` | 50GB | soft cap on retained data; oldest batches are dropped first |
| `--duckdb-threads` | 4 | threads the shared DuckDB engine may use. All tenants share this process-wide setting |
| `--duckdb-memory-limit` | 1GB | memory limit for the shared DuckDB engine before it spills to the temp directory |
| `--query-concurrency` | 6 | how many queries may read the store at once. Each one holds a read connection while it runs; six covers the dashboard's independent panels. `0` removes the cap |
| `--scan-chunk-rows` | 1200000 | sample rows materialised by one DuckDB statement in a wide scan. Larger chunks mean fewer statement setups and dictionary scans; DuckDB spill covers an oversized hash table. `0` disables chunking |
| `--read-only` | off | rejects ingest, useful for a query-only server with its own copy of the data directory |

## Monitoring

Scrape `/metrics`. The two metrics that matter operationally:

- `lidlesseye_ingest_errors_total` — agents failing to push (check auth, disk
  full, body limit)
- `lidlesseye_query_duration_seconds_total` / `lidlesseye_queries_total` — mean
  query latency; a rising mean means more batches (more rows in `samples`) fall
  inside the dashboard's default range (lower `--retention`, narrow the range,
  or give DuckDB more threads)

`lidlesseye_storage_bytes` vs your volume size is the other one to alert on.
Compare it with `logical_bytes` from `/api/v1/stats`: a large gap means freed
space is sitting in the file waiting to be reused, not that retention has
stopped working.

## Troubleshooting

**`failed to load eBPF: … missing target BTF info for type …`**
The kernel has no BTF for the loader to resolve the CO-RE relocations against,
so it cannot find where `task_struct.thread_pid` lives on this kernel. Check
`ls /sys/kernel/btf/vmlinux` (kernel ≥ 5.5, `CONFIG_DEBUG_INFO_BTF=y`); a
distribution kernel may ship it as a separate `kernel-debuginfo` package.

**`failed to load eBPF: the verifier rejected the program`**
The kernel is too old or the object was built for a newer one. Rebuild with
`LIDLESSEYE_BUILD_BPF=1`.

**`could not attach the CPU sampler to any CPU`**
`perf_event_paranoid` is 3, or the container lacks `CAP_PERFMON`:
`sysctl -w kernel.perf_event_paranoid=2`.

**Everything symbolizes as `[unknown]`**
The agent cannot read the profiled processes' files. In Kubernetes that is
almost always a missing `hostPID: true`; in Docker it is a missing
`--pid=host`. Binaries deleted at runtime fall back to the symbolic path in
`/proc/<pid>/maps` and cannot be opened at all — that is expected.

**off-CPU profiles are empty**
`finish_task_switch` may be absent or renamed on this kernel. Run
`RUST_LOG=lidlesseye_ebpf=debug lidlesseye collect --server …` and look for
`no candidate symbol could be attached`. The on-CPU profiler keeps working.

**The dashboard is empty but agents report success**
Check the profile type: agents produce `cpu` and `off_cpu`, the UI defaults to
`cpu`. A node that is idle for a minute legitimately has almost no CPU samples;
switch to `wall` to see blocked time.

**The first dashboard request after an upgrade times out**
The server logs now show each startup stage with an `elapsed_ms` value:
`opening tenant stores`, `opening DuckDB file`, `DuckDB schema is current;
skipping migration` (or a `stage=tables|columns|indexes` line when a migration
really is needed), `store ready`, and `all tenant stores opened`. If a stats
scan takes more than a second, it is also logged. A database already on the
current schema no longer rebuilds its indexes or rewrites `meta` on every open,
and the tenant catalogue computes stats and the distinct-series count in one
scan instead of two.

**`dropping reports after repeated upload failures` during a rollout**
The agent retries transport errors and 408/429/5xx for up to five minutes,
with backoff capped at 10 s. A rolling upgrade can keep the server endpoint
away longer than the old ~12 s budget: the old pod terminates, the new one
opens every tenant store before listening, and only then does the Service get
an endpoint. If the warning still appears, check the server pod's startup
progress lines above; a genuinely permanent 4xx is dropped immediately instead
of being retried.

**`open_files` / memory grows forever**
With DuckDB there is one file per tenant, never one per report, so service-name
cardinality cannot create files — but it does create distinct label strings in
`samples`, which cost dictionary space. Set `--service-name` to aggregate, or
lower `--retention`. If the resident set grows with the number of distinct
frames, that is the `frames` dictionary plus the in-memory frame cache;
`--duckdb-threads` bounds DuckDB's own worker memory, and
`--query-concurrency` bounds how many of those workers exist at once. Spill
files under `<data dir>/tenants/<tenant>/.duckdb-tmp` are deleted when the
process opens the store, so that directory is only large while a wide scan is
running — a persistent multi-gigabyte `.duckdb-tmp` means the scans are wider
than `--duckdb-memory-limit` allows, not that cleanup is broken.

**Requests return `408` or `503`, and the pod keeps restarting**
Both mean the server was asked for more scans than it could run at once.
`503 server is busy` is the honest one: every read slot was occupied for longer
than 15 s, so the request was refused instead of queued indefinitely.
`408` is the 60 s request timeout firing, which is the last resort.

The failure this replaces was worse than a slow response: query endpoints used
to run their DuckDB call inside the async handler, so four concurrent panel
refreshes could occupy the whole runtime, `/api/v1/health` would not be
answered, and kubelet would restart the container (`exitCode 137`) while the
browser saw 408s. If you are on a release that predates the fix, upgrading is
the fix.

To make the work cheaper rather than more parallel: narrow the dashboard's
range, lower `--retention` (fewer files to open per query), and check that
`--duckdb-threads` is not set to `0`/unset on a many-core host. Each of the
`parquet` store's queries opens every archived object's footer, so the number
of *files*, not the number of rows, is what the per-query cost tracks.

**Locating a slow request (store lock vs. query vs. I/O)**

Every tenant store publishes lock telemetry. `/api/v1/stats` returns a `locks`
object with the current owner (`idle`, `read`, `write`, `flush`, `compact`,
`archive`, `prune`, `maintenance`), how long it has held the connection, the
cumulative/total/max wait times and the count of waits over 100 ms. The server
also logs:

- `stage=read_slot_wait` — time spent in the async read semaphore (15 s cap → 503);
- `stage=store_lock_wait` — time spent waiting for the tenant's DuckDB connection,
  including `requester`, `holder` and `holder_held_ms`;
- `stage=query_exec` — blocking query duration over one second;
- `stage=store_lock_hold` (debug) — release of a labelled owner.

A chain of `requester=read holder=write` lines during ingest points at write
serialization; `holder=compact|archive|flush` points at background work on the
same connection; `read_slot_wait` without `store_lock_wait` means the query
concurrency cap, not the store, is the bottleneck.

**`database is locked` / `Could not set lock on file …`**
Another process has the tenant database open. DuckDB allows one writer per
file: stop the second `serve` instance (or the CLI `query`/`fsck` running
against the same data dir) and retry. Two replicas must each have their own
volume.
