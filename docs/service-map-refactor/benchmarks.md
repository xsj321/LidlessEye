# Service Map benchmarks

Measured on 2026-12-03. Everything below is a measurement, not an estimate.

## Environment

- Windows host, Docker Desktop kind cluster (`desktop-control-plane` + `desktop-worker`)
- Chromium 159 headless via Playwright, viewport 1440×900
- Repo state: `6e73706` (0.4.56) plus the benchmark harness
- Node 24.21.0, Next 15.5.29 dev server

## 1. Canonical layer (data / topology store)

Harness: `web/lib/topology/bench.spec.ts`, gated by `BR_TOPOLOGY_BENCH=1`.

```
node node_modules/@playwright/test/cli.js test -c playwright.unit.config.ts \
  -g "10k workloads" --reporter=line
```

Synthetic payload: 10 000 workloads, 2 pods each, one `app` container, 50 000
supplied edges (1 in 5 DNS). After canonical merging: **50 987 nodes /
12 386 edges**; main projection 10 000 nodes / 7 175 edges.

| step | mean (ms) |
|---|---|
| `buildTopology` (full ingest of payload) | 268.4 |
| `projectMain` | 18.2 |
| `projectNeighbor` (busiest workload, 33 hops) | 11.4 |
| `buildTopology` rebuild on next window | 202.4 |
| `diffTopology` (before optimisation) | 107.5 |
| `diffTopology` (after replacing `JSON.stringify` with field compares) | 46.4 |

The first run measured `diffTopology` at 107.5 ms because it serialised every
node's metric object. Replacing that with explicit numeric field comparisons cut
it to 46.4 ms on the same payload (11.3 k metric edges compared). The refresh
path (`buildTopology` + `diffTopology`) is now **≈265–317 ms** (rebuild varies
202–271 ms between runs on this host), still above the brief's P95 ≤100 ms
update target. Projections are within budget. The remaining cost is the full
rebuild of the window payload; an incremental ingest that patches the previous
topology from a delta would be needed to reach the target, and that is not
implemented.

## 2. Renderer frame pacing (G6 v5)

Harness: `web/e2e/bench.spec.ts`, gated by `BR_UI_BENCH=1` (`BR_UI_NODES` sets
workload count). 2 s sample idle after `fitView`, then 2 s with `graph.zoomBy`
every 16 ms (continuous zoom interaction).

| workloads | nodes/edges rendered | idle FPS | idle P95 frame | zoom FPS | zoom P95 frame |
|---|---|---|---|---|---|
| 1 000 | 1 000 / 2 000 | 60.5 | 16.8 ms | 36.6 | 50.0 ms |
| 3 000 | 3 000 / 6 000 | 60.5 | 16.7 ms | 14.8 | 133.3 ms |

Idle rendering meets 55 FPS at both sizes. Continuous zoom does **not** meet
the 50 FPS target: G6 re-renders every node and edge per zoom event, and the
cost grows roughly linearly with element count. The 10 000 workload target was
not attempted successfully (expected to be far below 50 FPS with the current
renderer path).

## 3. Renderer comparison (G6 vs Sigma.js/Graphology vs PixiJS)

Not measured yet. Status per candidate:

- **G6 v5** (current): measured above. Supports per-node ports and arbitrary
  shapes, which the container-row UI needs.
- **Sigma.js + Graphology**: WebGL node-link renderer; nodes are points/shapes,
  no per-container port anchors — container-row endpoints would have to be
  drawn as a second overlay or custom node programs.
- **PixiJS**: general WebGL scene graph; fastest path, but the card + row +
  port geometry, hit testing, labels and edge routing would be rebuilt by hand.

The brief requires this comparison to be measured. A fair comparison needs the
same three columns, per-container ports and curved edges in each renderer; that
prototype work is not done yet, so no recommendation is drawn from numbers.
What the numbers already show is a concrete ceiling: the current DOM/canvas
card renderer cannot hold 50 FPS while zooming at 1 000 nodes, let alone 10 000,
regardless of which renderer wins the comparison.

## 4. Reproduction

```
# canonical layer
cd web
BR_TOPOLOGY_BENCH=1 node node_modules/@playwright/test/cli.js test \
  -c playwright.unit.config.ts -g "10k workloads" --reporter=line

# renderer, 1000 then 3000 workloads
BR_UI_BENCH=1 BR_UI_NODES=1000 node node_modules/@playwright/test/cli.js test \
  e2e/bench.spec.ts --timeout=180000 --reporter=line
```

Both harnesses are excluded from CI (gated by env) because they take minutes and
their thresholds are informational, not gates.
