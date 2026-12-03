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

Measured with the same 1 000 / 3 000 node counts, all in the same headless
Chromium. Important caveat: this host has no GPU in headless mode, so both WebGL
renderers run on **SwiftShader** (software), confirmed via
`WEBGL_debug_renderer_info` → `SwiftShader Device (Subzero)`. The numbers show
relative behaviour on a software rasteriser, not GPU performance.

| renderer | 1 000 nodes zoom FPS | 3 000 nodes zoom FPS | node shape |
|---|---|---|---|
| G6 v5 (product map) | 36.6 | 14.8 | cards, rows, labels, ports |
| Sigma.js (`e2e/bench-renderer.spec.ts`, `/bench-sigma`) | 56.2 | 45.7 | points + lines |
| PixiJS (`/bench-pixi`) | 17.1 | 13.4 | rects + lines, single Graphics |

All three were sampled the same way: 2 s of `requestAnimationFrame` while the
camera (G6 `zoomBy`, Sigma `camera.animate`, Pixi stage scale) updates every
16 ms.

Reading of the numbers:

- Sigma keeps the most headroom for pure node-link graphs even in software, but
  its nodes are points; per-container ports and card rows are not part of it.
- The Pixi harness draws 2 000/6 000 stroked segments in one `Graphics`; that
  tessellation dominates and makes 17 FPS a floor, not a ceiling. A fair Pixi
  comparison needs instanced rectangles + a line batch.
- G6 is the only one measured on the real product geometry, and it is the only
  one that already renders ports, rows, curved edges and labels.

No renderer is selected by these numbers. The brief asks for a like-for-like
comparison; that requires implementing the three-column card + container-row
ports in Sigma and Pixi before the table can decide anything. The current data
does establish that the interaction target (≥50 FPS while zooming at 1 000+)
is not met by the product map, and that WebGL renderers keep more headroom for
the same element count.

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
