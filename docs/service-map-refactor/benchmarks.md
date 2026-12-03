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
| `applyWireMetrics` (structure-preserving refresh, no rebuild) | **92.7** |

The first run measured `diffTopology` at 107.5 ms because it serialised every
node's metric object. Replacing that with explicit numeric field comparisons cut
it to 46.4 ms on the same payload (11.3 k metric edges compared). A refresh that
rebuilds and diffs is still **≈265–317 ms**.

The store now keeps a wire→canonical index (`CanonicalTopology.index`) from the
last full build. When a refresh arrives with the same node ids, replica ids,
declared containers, and the same set of edge rows, `applyWireMetrics` copies
the new counters onto the existing objects and returns a metric-only update:
**92.7 ms** for the same 10 k workloads / 50 k wire rows, inside the P95 ≤100 ms
target. The fast path falls back to a full rebuild as soon as a pod, container,
node, or edge is added or removed. `projectMain`/`projectNeighbor` stay within
budget; the remaining fast-path cost is the two wire loops (9 k nodes, 50 k edge
rows).

## 2. Renderer frame pacing (G6 v5)

Harness: `web/e2e/bench.spec.ts`, gated by `BR_UI_BENCH=1` (`BR_UI_NODES` sets
workload count). 2 s idle sample after the fit, then 2 s of wheel events every
16 ms over the canvas (the product's zoom gesture), then the harness stops and
G6 commits one sharp re-render.

| workloads | nodes/edges rendered | idle FPS | idle P95 | zoom FPS | zoom P95 |
|---|---|---|---|---|---|
| 1 000 | 1 000 / 2 000 | 60.3 | 16.8 ms | 60.3 | 16.7 ms |
| 3 000 | 3 000 / 6 000 | 60.2 | 16.7 ms | 60.4 | 16.7 ms |

Zoom is now transform-only during the gesture: the canvas is CSS-scaled at the
pointer and G6 is asked for one `zoomBy` after 160 ms of quiet. Before that
change G6 re-rendered every card per wheel event and measured **36.6 FPS at
1 000** and **14.8 FPS at 3 000** (P95 50 ms / 133 ms) — both below the brief's
50 FPS floor. With the preview the gesture holds display refresh at 3 000 nodes;
the commit frame re-renders once, after the user has stopped moving.

Trade-off recorded on purpose: the canvas is blurry while the gesture is in
flight and sharp again ~160 ms after it stops. Hit testing, selection and the
metric update path are untouched because the transform is removed before the
next frame is painted at the new zoom.

## 3. Renderer comparison (G6 vs Sigma.js/Graphology vs PixiJS)

Measured with the same 1 000 / 3 000 node counts, all in the same headless
Chromium. Important caveat: this host has no GPU in headless mode, so both WebGL
renderers run on **SwiftShader** (software), confirmed via
`WEBGL_debug_renderer_info` → `SwiftShader Device (Subzero)`. The numbers show
relative behaviour on a software rasteriser, not GPU performance.

| renderer | 1 000 nodes zoom FPS | 3 000 nodes zoom FPS | node shape |
|---|---|---|---|
| G6 v5, re-render per event (before) | 36.6 | 14.8 | cards, rows, labels, ports |
| G6 v5, CSS preview + one commit (now) | 60.3 | 60.4 | cards, rows, labels, ports |
| Sigma.js (`e2e/bench-renderer.spec.ts`, `/bench-sigma`) | 56.2 | 45.7 | points + lines |
| PixiJS primitives (`/bench-pixi`) | 17.1 | 13.4 | rects + lines, single Graphics |
| PixiJS cards (`/bench-pixi?mode=cards`) | 29.8 | 17.6 | 232 px cards, two rows, ports, labels |

All renderers were sampled the same way: 2 s of `requestAnimationFrame` while the
camera updates every 16 ms. G6's preview row is not a like-for-like render cost
— it scales the painted canvas rather than re-rendering — which is exactly the
interaction optimisation that makes the product meet the 50 FPS floor at these
sizes.

Reading of the numbers:

- Sigma keeps the most headroom for pure node-link graphs even in software, but
  its nodes are points; per-container ports and card rows are not part of it.
- The Pixi card prototype draws the same furniture (rect, two container rows,
  ports, one label per card) and lands at **29.8 / 17.6 FPS** — G6 keeps 60 FPS
  at both sizes with the same furniture, because the wheel gesture only scales
  the painted canvas. A GPU-backed host would change the absolute numbers, not
  the ordering.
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

## 5. D3 product map (current renderer)

The map is now D3 + SVG (`web/components/views/service-map/d3-map.tsx`):
keyed joins, one `<g>` per workload card, one path per aggregated edge, and
wheel zoom previewed as a compositor-only transform that is committed to the
d3-zoom transform once the gesture settles.

| workloads | idle FPS | idle p95 | zoom FPS | zoom p95 |
|---:|---:|---:|---:|---:|
| 1 000 | 60.6 | 16.7 ms | 60.8 | 16.8 ms |
| 3 000 | 60.7 | 16.7 ms | 55.7 | 33.3 ms |
| 10 000 | 60.6 | 16.7 ms | 43.2 | 83.2 ms |

Measured with `BR_UI_BENCH=1 BR_UI_NODES=<n>` in Chromium on the same
software-rendered host as section 3. Zoom is a continuous wheel stream at
16 ms; idle is sampled for two seconds without input.

Findings:

- The idle target (60 FPS) holds even at 10 000 cards, because only the
  aggregated workload projection reaches the DOM (ports and container rows
  live in the neighbour view).
- The interaction target (50 FPS) holds at 1 000 and 3 000. At 10 000 the
  browser spends the frame rasterising a very large transformed layer, not in
  JavaScript: the DOM is static during the gesture and only one style
  transform changes. Canvas edges and viewport culling are the next levers;
  they are not implemented yet, so 10 000 workloads does not meet the brief
  during zoom and this gap is reported rather than rounded away.
- The wheel preview makes the map blurry during the gesture and sharp ~160 ms
  after it. That trade is deliberate: without it the same gesture measured
  31.7 FPS at 1 000 workloads, because every wheel tick re-transformed the SVG.

## Round 8 update - 10k zoom measurement

The 10k workload benchmark now hides edge groups and the card meta line while the
wheel preview transform is live (`.d3-previewing`), then restores them when the
transform commits ~160 ms after the last tick.

Measured with `BR_UI_BENCH=1 BR_UI_NODES=10000` (SwiftShader, no GPU):

| nodes | idle FPS | zoom FPS | zoom p95 |
| --- | --- | --- | --- |
| 1 000 | 60.6 | 60.8 | 16.7 ms |
| 3 000 | 60.5 | 53.3 | 33.3 ms |
| 10 000 | 60.8 | 31.4 | 83.4 ms |

So 1k and 3k clear the 50 FPS zoom target, 10k does not: the 10k SVG layer is
50k path elements plus 10k cards and re-rasterising them during a scale transform
is the limit. Edges alone are not the whole cost (hiding them only moved 25.4 to
31.4 FPS), so the next step is a Canvas/hybrid card layer, not just a Canvas edge
layer. Hiding the card text during the gesture made it worse (style recalc over
10k elements), so that change was reverted.

## Round 9 update - pan measurement at 10k

The benchmark now measures panning too (real pointer drag, the plain d3 zoom
transform, no CSS preview). With `BR_UI_BENCH=1 BR_UI_NODES=10000`:

| nodes | idle | zoom | pan |
| --- | --- | --- | --- |
| 1 000 | 60.6 | 60.8 | not measured |
| 3 000 | 60.5 | 53.3 | not measured |
| 10 000 | 60.5 | 34.3 | **6.9 FPS** (p95 1 017 ms) |

Edges are hidden for the duration of a pan gesture (`d3-previewing` on zoom
start), so 6.9 FPS is the 10k SVG cards alone being re-rasterised every frame.
That confirms the limit is the SVG card layer, not the edges: meeting the
10k pan target needs a Canvas/hybrid card layer, which is not implemented yet.
The benchmark timeout had to be raised to 180 s at 10k.

## Round 10 - pan preview and measured limits

- Dragging now previews as a compositor `translate` on the SVG (class
  `d3-panning`, `will-change: transform`); the d3 viewport is committed once on
  pointerup. A drag that starts on a card pans too, and the following click is
  suppressed so a pan never selects a node.
- Wheel previews also promote the SVG to its own layer (`.d3-previewing`),
  which lifted 10k zoom from 34.3 to ~44 FPS in a clean run.
- Pan measurements (SwiftShader, no GPU): 3 000 workloads **50.9 FPS**
  (p95 33 ms) - meets the 50 FPS target; 10 000 workloads **7.3 FPS**
  (p95 1 050 ms) - still fails. Translating the SVG root does not avoid
  re-rasterising 10k cards, so the 10k pan target needs a Canvas/hybrid card
  layer; that is recorded as the remaining performance gap instead of being
  claimed as solved.

## Stability run (30 minutes, live OTel demo data)

`C:\Users\xsj32\AppData\Local\Temp\stability.cjs` opened the D3 map against the
live API (`127.0.0.1:14040`, tenant `default`), sampled rAF for one second every
30 s and clicked Refresh each time. 61 samples:

- idle FPS: 60 for every sample
- node count: 35 -> 36 (the demo gained a workload), no relayout churn
- JS heap: 77.6 MB steady, dropped to 64.8 MB after GC, no growth trend
- page errors: 0

Machine variance note: the 10k numbers move a lot between runs on this host
(SwiftShader, no GPU, other dev servers running). Observed zoom FPS at 10k:
11.5-44.2, pan 6.6-7.3; 3k pan 50.9, zoom 53-58. Only the 3k targets are met.

## Round 11 - viewport culling at 10k

Zoom and pan now cull every card whose box does not touch the viewport (±160 px
in screen space); edges disappear when either end is culled. The transform
preview then moves a ~100-card layer instead of 10k cards.

| 10 000 workloads | before | after |
| --- | --- | --- |
| zoom | 11.5-44.2 (unstable) | **53.1 FPS** (p95 16.7 ms) |
| pan | 6.6-7.3 | **15.3 FPS** (p95 267 ms) |

Zoom now meets the >=50 FPS target at 10k. Pan does not: the culled SVG still
re-rasterises on every compositor translate, so 10k panning needs the Canvas
card layer. Edges are also hidden while panning (`.d3-panning [data-edge]`).

## Round 12 - Canvas hybrid card layer (10k targets met)

Above 1500 cards the map paints cards and edges into one canvas and drops the
SVG groups entirely (they were 10k hidden nodes: every pointermove still paid a
style recalc over the subtree). The SVG keeps zoom/pan/hover wiring; the
canvas is culled to the viewport and re-drawn once per committed transform.
Small maps keep DOM cards (selection, hover, tooltips unchanged).

| 10 000 workloads | before | after |
| --- | --- | --- |
| idle | 60.6 | **60.3** |
| zoom | 53.1 | **60.2** |
| pan | 15.3 | **60.0** (p95 16.8 ms) |

All three targets (>=55 idle, >=50 pan/zoom) are now met at 10k on this host.
Caveat: in hybrid mode cards are canvas pixels, so node-level DOM selection
(click/keyboard) is not available there; search still centres the map.
