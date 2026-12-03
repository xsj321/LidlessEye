# Service Map Refactor — Architecture Audit (Phase 1)

Date: 2026-12-03 · Baseline commit: `93a593b` (v0.4.53) · Audit author: engineering session
Status: **audit only** — no schema, API, or renderer changes are included in this document.

Scope: the dashboard's Service Map (`/api/v1/servicemap*`) and its Neighbor
(upstream/downstream) view, plus the DuckDB topology tables and the profiler
queries the details panel joins. Profiling/flamegraph internals are in scope
only where the map consumes them.

Verification method: source inspection of `crates/lidlesseye-servicemap`,
`crates/lidlesseye-core/src/{store,parquet}.rs`, `crates/lidlesseye-server/src/api.rs`,
`web/components/views/service-map*`, `web/lib/{api,types,store}.ts`; plus live
responses from the local kind cluster running 0.4.53 (38 nodes / 185 edges in a
2 h window, OTel demo in `otel-demo`). Performance targets are **not** measured
yet; section 11 describes the harness that will produce them.

---

## 1. Existing architecture

```
                        (one DuckDB file per tenant + Parquet archives)

 agent (eBPF conntrack + cgroup/k8s metadata)
        │  ServiceMapBatch {start_ns, end_ns, nodes[], edges[]}
        ▼
 POST /api/v1/servicemap/ingest ──► Store::append_servicemap
                                        │  append-only per bucket
                                        ▼
                              net_nodes / net_edges (DuckDB)
                                        │
 GET /api/v1/servicemap ────────────────┘  SUM over buckets, resolve external
        │   ServiceMap {nodes[], edges[], truncated}
        ▼
 web: DashboardStore → ServiceMapView
        │   (search, kind spotlight, selected id, focus lens, sheet height)
        ├── G6ServiceMap        (main graph, rect nodes with container ports)
        └── NodePanel (bottom sheet)
              ├── G6Neighborhood  (callers | self | callees, container rows)
              ├── useNodeData     (history, profile types, top, flamegraph)
              └── panel-tabs      (SLO, Instances, CPU, Memory, Net, DNS, Profiling)
```

The renderer is canvas-based (G6 v5). Business state lives in React state in
`service-map-view.tsx`; the renderer is fed derived arrays on every change and
is not read back as a source of truth. The details panel re-queries the backend
per selected node (`servicemap/history` + profiler queries) and derives upstream
/downstream relationships from the same `ServiceMapPayload`.

## 2. DuckDB schema inventory (topology tables)

Schema is defined in `crates/lidlesseye-core/src/store.rs` (`CREATE TABLE IF NOT
EXISTS`, plus `NET_EDGE_COLUMNS` / `NET_NODE_COLUMNS` migrations) and mirrored for
cold Parquet files in `crates/lidlesseye-core/src/parquet.rs`. One database file
per tenant; hot rows are compacted into hourly Parquet archives; there is no
parallel topology store.

### net_nodes — one row per (bucket, node)

| column | type | meaning |
|---|---|---|
| `bucket_ns` | BIGINT | observation bucket (agent flush window) |
| `node_id` | VARCHAR | `namespace/name`; bare name for externals |
| `namespace` | VARCHAR | k8s namespace (empty for external) |
| `workload` | VARCHAR | owning workload name when known |
| `service` | VARCHAR | display name (`app.kubernetes.io/name` or workload) |
| `kind` | VARCHAR | `workload` \| `service` \| `external` |
| `k8s_node` | VARCHAR | agent node that observed it |
| `rx_bytes` / `tx_bytes` | BIGINT | bytes in the window |
| `connections` / `retransmits` | BIGINT | counters in the window |
| `pods` / `ready` | BIGINT | replica gauge (max across agents) |
| `instances` | VARCHAR(JSON) | `[{name,uid,node,ready,phase}]`, newest, bounded |
| `containers` | VARCHAR(JSON) | container names of the workload's pods (gauge) |

### net_edges — one row per (bucket, directed edge)

PK-equivalent uniqueness per `(bucket_ns, client_id, server_id, protocol,
client_pod, server_pod, host, sql)`:

| column | type | meaning |
|---|---|---|
| `client_id` / `server_id` | VARCHAR | node ids |
| `protocol` | VARCHAR | `http`, `grpc`, `postgres`, `redis`, `dns`, `tcp` … |
| `client_container` / `server_container` | VARCHAR | per-endpoint container, may be empty when not attributable |
| `client_pod` / `server_pod` | VARCHAR | pod UIDs when the end is a pod |
| `connections` / `retransmits` | BIGINT | counters |
| `tx_bytes` / `rx_bytes` | BIGINT | directional bytes |
| `rtt_us_sum` / `rtt_samples` | BIGINT | sum of closed-connection RTTs and sample count |
| `host` / `sql` | VARCHAR | last HTTP Host / last DB statement |

Profile tables in the same database (`batches`, `samples`, `stacks`, `frames`)
are joined only through `service_name` for `cpu_ns`; they carry no pod/container
identity beyond labels. **No table stores request count, error count, p95, or
container image/state.** Those must be reported as Unavailable unless a future
agent field adds them.

## 3. Entities and relationship semantics

- **Node id** = `node_id(namespace, name)` → `"ns/name"`; external aggregate id is
  `lidlesseye_core::servicemap::EXTERNAL_ID`; split external hosts use
  `EXTERNAL_HOST_PREFIX + host`. Ids are stable across windows and are the join
  key everywhere.
- **Kinds**: `workload` (a Deployment/StatefulSet/DaemonSet/Job as observed via
  cgroups), `service` (ClusterIP virtual address), `external` (outside the
  cluster, or inside but not attributable).
- **Hierarchy is implicit, not stored**: a `workload` node carries `pods`,
  `ready`, `instances[]`, `containers[]`; there are no pod/container nodes in
  DuckDB and no parent/child table. Pod UIDs exist only on edges
  (`client_pod`/`server_pod`) and in `instances[].uid`.
- **Edge direction** = socket direction (client opened → server accepted).
  Aggregate query sums counters per (client, server, protocol, containers,
  pod uids, host, sql). External traffic is split by `host` into at most
  `MAX_EXTERNAL_HOSTS` busiest hosts; the rest stays on the aggregate external
  node. `MAX_NODES` clips the graph and sets `truncated`.
- **Container attribution** comes from the *local* agent only. A ClusterIP hides
  the accepting pod, so `server_container` is completed by two non-guessing
  rules in `crates/lidlesseye-servicemap/src/lib.rs::fill_missing_containers`:
  reverse-direction fill, and a per-node singleton fill. A peer with no known
  container (e.g. `otel-demo/flagd`, which never initiates traffic) stays empty
  and is genuinely undetectable at L4.

## 4. API contracts consumed by the Service Map

| endpoint | method | request | response (used fields) |
|---|---|---|---|
| `/api/v1/servicemap` | GET | `from`, `until`, selector, tenant header | `{from_ns,until_ns,nodes[],edges[],truncated}` — `MapNode`/`MapEdge` above |
| `/api/v1/servicemap/history` | GET | `node` (required), `from`, `until`, `buckets` (1–600), `protocol?` | `{node,from_ns,until_ns,step_ns,points[],edges[],instances[],containers[],protocol}` |
| `/api/v1/servicemap/histogram` | GET | `from`,`until`,`buckets`,`metric` (`connections` default) | `{points[]}` dense |
| `/api/v1/servicemap/ingest` | POST | agent batch JSON | `{accepted,nodes,edges}` |
| `/api/v1/profile_types` | GET | selector + range | `{profile_types:[{name,unit,total_value?,batch_count?}]}`; empty when only kernel samples exist |
| `/api/v1/timeseries` | GET | `profile_type`, selector, `buckets` | buckets for the tab charts |
| `/api/v1/top` | GET | `profile_type`, selector, `limit` | hottest functions for the panel |
| `/api/v1/flamegraph`, `/flamegraph/stream` | GET | `profile_type`, selector, `max_nodes` | tree; stream = NDJSON for spans > 1 h |
| `/api/v1/profiling/directives` | GET/PUT | `{workload,enabled,kind:"go_heap"}` | Go heap switch state |
| `/api/v1/memory/coverage` | GET/POST | `{workload,detected,attached}` | Memory page rows / agent coverage reports |
| `/api/v1/capabilities` | GET/POST | — | reader capability matrix |
| `/api/v1/version` | GET | — | dashboard version stamp |

Response field names are consumed verbatim by `web/lib/types.ts`; none may be
renamed without a compatibility layer. `servicemap` and `servicemap/history` are
already cached for 10 s (GET) and are subject to the supersede middleware keyed
by client + route + `node`/`profile_type`.

## 5. Frontend data flow and current components

| file | role | notes |
|---|---|---|
| `web/components/views/service-map-view.tsx` | page: fetch `/servicemap`, search, kind spotlight, sheet layout, selection | `map` state; `selected`, `focus`, `kindFilter`, `panelHeight` |
| `web/components/views/service-map/g6-map.tsx` | main graph (G6), card layout, ports, fit, focus lens, camera | builds cards from node + incident edges; no metrics encoding |
| `web/components/views/service-map/g6-neighborhood.tsx` | 3-column container graph for one workload | pods = cards, containers = rows/ports, hops + peer arcs |
| `web/components/views/service-map/node-panel.tsx` | bottom sheet, tabs, Go heap switch | owns sheet height/split persistence |
| `web/components/views/service-map/use-node-data.ts` | per-node history + profiler data, flamegraph cache | profile fetch gated on selector/profile type |
| `web/components/views/service-map/panel-tabs.tsx` | SLO/Instances/CPU/Memory/Net/DNS/Profiling tabs | joins history + profiler queries |
| `web/lib/api.ts` | typed fetch wrappers | cache-busting `fresh=1` available |
| `web/lib/store.ts` | dashboard state: view, time range, auto refresh, settings | single external store |
| `web/e2e/dashboard.spec.ts` | 12 Playwright tests over mocked `/api/v1/**` | canvas assertions via `window.__g6Map` / `__g6Neighborhood` |

## 6. Metrics and status semantics (what the backend actually guarantees)

- `connections` = new TCP connections observed in the window; `retransmits` =
  TCP retransmissions. They are **not** request counts for HTTP/2 or keep-alive.
- `tx_bytes`/`rx_bytes` = directional payload bytes; available only from the eBPF
  source (`/proc` fallback leaves them zero).
- `rtt_us` = mean of RTTs of connections that **closed** in the window;
  `rtt_samples` is the weight. A zero with zero samples means "no evidence", not
  "fast".
- `pods`/`ready` and `containers` are gauges (newest sample; merge keeps the
  larger list, never a sum). `instances[]` is the newest bounded observation.
- `runtime` (`go`/`jvm`/`native`/empty) is evidence from profiler labels, not an
  image-name guess; empty means unknown.
- `cpu_ns` is on-CPU time from profile batches joined by `service_name`.
- There is **no** request rate, error rate or percentile latency in topology
  data. Panels may show connection/byte/retransmit/RTT only; request-based SLO
  cards must keep their current "derived from TCP" caveat or show Unknown.

## 7. Data-loss points found (why previous iterations regressed)

| Requirement | Current state | Root cause | Fix layer |
|---|---|---|---|
| Main view = Workloads + External only | ClusterIP `service` nodes are drawn as first-class nodes next to workloads | Agent/query model keeps services as nodes; UI renders all kinds | View model (collapse service nodes into their workload/external projection) |
| Workload type (Deployment/StatefulSet/DaemonSet) | Not shown | Not present in `ServiceNode`/`net_nodes`; agent only records `workload` name | Backend agent + schema additive column before UI can show it |
| Namespace / cluster | Namespace available; cluster not modelled | `cluster` has no field anywhere | Additive field or UI Unknown |
| Ready/health on card | `ready/pods` in meta line only; no health state | Derived status never computed; no conditions stored | View model (derive from ready/pods/phase) |
| Pod hierarchy in Neighbor view | One card per instance, but containers are rows; pod identity only in card label; edges do not pick a pod | Edges carry `client_pod`/`server_pod`, but G6 edges resolve only container names → any pod with the same container name matches | Canonical layer must make pod UID part of the endpoint id |
| Container identity | Synthesized list `containers ∪ traffic names`; no stable container id | No container table/ids in data; container name is per pod | Canonical layer: container entity id = podUid + container |
| Edge metrics visualization | Fixed 1.1 px stroke, no labels/width/animation | Renderer builds edges without metric style | View model + renderer style function |
| Request/error/latency metrics | Absent | Not collected | Keep Unknown; no fabrication |
| Filters (namespace, type, health) | Only text search + kind spotlight | No filter model | View model + UI |
| Edge selection/details | Not implemented (hover only) | G6 selection not wired | Renderer + panel |
| Real-time incremental updates | Full `setData` + full relayout on every metrics refresh | No diffing; renderer rebuilds all nodes | Topology store + update pipeline |
| Layout stability | Deterministic columns; recomputed per payload | Layout derived from current payload, not incremental | Layout cache keyed by node id |
| Renderer as source of truth | Component derives rows/ports from payload on each render | No canonical layer | Topology store |
| Deleting/venishing nodes | Payload-driven; selection may outlive | No versioned model | Topology store reconciliation |

## 8. Features that must be preserved (verified by reading code + tests)

Search (with `/` and Ctrl-K), kind spotlight (workload/service/external),
focus lens (selected + incident edges only), bottom-sheet with resizable split,
Neighbors collapse, per-pod cards, container→container hops where attributable,
same-column peer arcs above cards, zoom/fit, node click → details, tabs (SLO,
Instances, CPU, Memory, Net, DNS, Profiling), Go heap switch, flamegraph panel
(lazy + 60 s cache), links to full flamegraph, Memory page Go rows, trend/pager,
auto-refresh freeze on the flamegraph page, e2e coverage (12 tests), 10 s GET
cache, supersede keying (per node/profile_type), 1 h streaming flamegraph.

## 9. Target architecture (to implement)

Four layers, one canonical model:

```
DuckDB + /api/v1/*  ──►  Data layer (typed fetch adapters, unchanged contracts)
                              │ raw ServiceMapPayload / history / profiler rows
                              ▼
                        Topology store (canonical entities, ids, hierarchy, metrics,
                        version; structural vs metric-diff detection)
                              ▼
                        View-model layer (main projection: workloads + external,
                        aggregated edges; neighbor projection: pods × containers,
                        unresolved hops preserved)
                              ▼
                        Renderer adapter (G6 or benchmarked alternative; styling,
                        camera, picking, LOD; never owns business state)
```

Canonical entities (adapter, not schema):

- `workload:<ns>/<name>` — k8s kind (Unknown until data exists), namespace,
  ready/total pods from gauges, containers from instances.
- `pod:<ns>/<workload>/<instance.name or uid>` — built from `instances[]`;
  parent = workload; carries uid, node, ready, phase.
- `container:<podUid>:<name>` — parent = pod; identity exists only when a pod is
  identifiable; otherwise the container hangs off the workload as *unresolved*.
- `service:<ns>/<name>` — ClusterIP; **not rendered** in main view; resolved to
  its backing workload when ids allow, else kept as a `service` chip in details.
- `external:<host>` / `external:unknown` — no pods/containers/health.
- Edges: `clientPod? clientContainer? → serverPod? serverContainer?`, keyed by
  original `(client,server,protocol,host,sql,podUids)`, retaining original ids
  array for provenance. `unresolved` stays unresolved — never invented.
- Metrics attached to entities/edges: connections, retransmits, tx/rx bytes,
  rtt mean+weight, cpu_ns, lastSeen; `null` where the backend has no evidence.

Update pipeline: normalize → merge by id → diff structural vs metric → apply
batched → emit one render update per frame. Selection by stable canonical id.

## 10. Renderer assessment

Current: `@antv/g6@5.1.1`, canvas rendering, rect nodes with fractional ports,
cubic edges, ~38 nodes/185 edges on the local demo at zoom 0.47. No measured
frame-rate or memory data exists; no 10k-node test exists.

Plan: build a synthetic topology generator + a measurement page (FPS during
pan/zoom, 10 000 metric updates/s, time-to-first-paint, memory over 30 min) and
benchmark G6 against Sigma.js+Graphology and a PixiJS custom batch renderer
using the same canonical model and card/port semantics. Decision gate: G6 is
kept only if it meets the targets with incremental updates and viewport culling;
otherwise the renderer adapter is swapped behind the view-model boundary. The
brief's prohibition on DOM-per-node is respected either way (no React Flow).

## 11. Component disposition

- Keep/refactor: `service-map-view.tsx` (thin page: fetch + filters + shell),
  `node-panel.tsx`, `panel-tabs.tsx`, `use-node-data.ts` (split profiler data
  from topology), `web/lib/api.ts`, `web/lib/types.ts` (additive canonical
  types), `web/lib/store.ts` (add view/filter/selection by canonical id).
- Replace: `g6-map.tsx` and `g6-neighborhood.tsx` become **renderer adapters**
  fed by the view model; their layout/ports/edge-style code moves into modules
  (`topology/layout`, `topology/cards`, `renderer/edges`).
- New: `web/lib/topology/{types,store,validate,project-main,project-neighbor,
  update}.ts`; `web/lib/topology/__tests__/*`; benchmark page + synthetic data.
- Removed: nothing further until parity is proven (previous removal of
  `graph-canvas/edge-layer/neighborhood/neighbor-card/node-card` is done and
  recorded; those were SVG geometry, not business logic).

## 12. Testing plan

1. **Compatibility**: golden `ServiceMapPayload`/history fixtures parsed by the
   adapter; stable id test; no renamed API fields (contract snapshot test).
2. **Hierarchy**: workload→pod→container projection from `instances[]` +
   containers; multiple pods/containers; sidecar; external; unresolved cluster IP.
3. **Projection**: main view aggregates container edges to workload edges and
   preserves `originalIds`; neighbor view expands exactly the same set; round-trip
   consistency (sum of neighbor connection counts equals main aggregated count).
4. **Updates**: metric-only update doesn't change graph structure/layout;
   structural add/remove keeps selection; stale timestamp ignored; batching.
5. **UI**: existing Playwright suite migrated to canonical ids; plus filters,
   edge selection, return-to-main preserving selection/time range.
6. **Performance**: measured harness, recorded results (not targets).

## 13. Phased plan and exit criteria

- **P1 (this)**: audit doc; no schema/API changes. Exit: this file reviewed.
- **P2**: canonical types + adapter + store + validation; fixtures; unit tests.
  Exit: adapters parse every existing API response shape; ids stable.
- **P3**: main view projection (workloads + external, aggregate edges with
  metrics, tooltip/edge selection), layout module, no metrics→relayout.
  Exit: parity of search/spotlight/focus/zoom, Playwright updated.
- **P4**: neighbor view projection via pod+container ids; hierarchy UI;
  upstream/downstream filters; unresolved marking. Exit: container→container for
  all attributable hops; unresolved shown as such.
- **P5**: benchmark G6 vs Sigma/Pixi, pick renderer, incremental updates, LOD,
  culling. Exit: measured report; targets met or documented gaps.
- **P6**: regression + performance + compatibility reports; upgrade path.

## 14. Known limitations / open questions

- Workload type and cluster name are not in the data; adding them requires an
  agent change + additive DuckDB columns (non-destructive) — out of P2 unless
  approved.
- L7 request/error/p95 cannot be shown without new collection; cards will show
  Unknown rather than derived guesses.
- `service` nodes are part of the current API payload; removing them from the
  main view is a view-model decision, not an API change.
- Multiple pods of one workload share container names; only `client_pod`/
  `server_pod` on edges can disambiguate, and they are often empty for
  pre-attribution data — those hops must render unresolved.
- 10 s response cache and supersede middleware constrain how aggressively the
  UI can poll; incremental metrics updates must respect them.

## 15. Source anchors

- Schema: `crates/lidlesseye-core/src/store.rs:5327-5365`, migrations
  `:5525-5542`, Parquet mirror `crates/lidlesseye-core/src/parquet.rs:124-131`.
- Query: `crates/lidlesseye-servicemap/src/lib.rs::servicemap` (`:722`),
  `fill_missing_containers` (`:672`), history (`:935`), histogram (`:996`).
- API handlers: `crates/lidlesseye-server/src/api.rs:1143` (map),
  `:1228` (history), `:1286` (histogram), `:1097` (ingest), `:1192`
  (`runtime_by_workload`).
- Frontend: `web/components/views/service-map-view.tsx`,
  `web/components/views/service-map/{g6-map,g6-neighborhood,node-panel,
  use-node-data,panel-tabs}.tsx`, `web/lib/{api,types,store}.ts`.
- Tests: `web/e2e/dashboard.spec.ts`, `web/e2e/wide-map.spec.ts`,
  `crates/lidlesseye-servicemap/src/lib.rs` tests module.
