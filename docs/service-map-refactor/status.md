# Service Map refactor — status

The audit is `architecture-audit.md`, the measurements are `benchmarks.md`.
This file tracks what shipped and what is still open.

## Phase status

| phase | state | evidence |
|---|---|---|
| 1. audit | done | `architecture-audit.md` (schema, API, data loss, target layers). |
| 2. canonical layer | done | `web/lib/topology/` — adapter, projections, diff, store, render. Unit tests in `topology.spec.ts`. Both maps render from it (0.4.54). |
| 3. main view | done | workload + external cards only; container traffic summed per workload pair; zoom controls, search focus, kind spotlight. |
| 4. neighbour view | done | one card per pod, one row per container, hops join container ports; unresolved hops dashed; peer arcs in the gutter above cards. |
| 5. incremental updates | done | metrics-only refresh patches counters in place through `CanonicalTopology.index` (no relayout, viewport kept); viewport e2e test. |
| 6. performance | measured | `benchmarks.md`: canonical layer 10k/50k, G6 frame pacing, Sigma/Pixi comparison, software-WebGL caveat. |

## Requirements from the brief

- Schema and API are unchanged; no migration. The canonical layer is additive.
- Unknown endpoints are kept (`unknown:` nodes) but not drawn as invented cards;
  unresolved hops are dashed in the neighbour view.
- Renderer never owns business state: cards/ports are rendered from canonical
  ids; selection/focus are view state.
- Structural vs metric updates are separated; metrics batch into one frame.
- 10k workloads / 50k wire rows: full ingest 259–268 ms, rebuild 278–291 ms,
  structure-preserving refresh **92.7 ms**, projections 10–20 ms.
- G6 frame pacing at 1k/3k workloads: 60 FPS idle and zooming after the CSS
  zoom preview; Sigma/Pixi numbers are primitive-level only.

## Open items

- PixiJS now has a card-fidelity prototype (`/bench-pixi?mode=cards`: rect,
  two container rows, ports, label): 29.8 FPS at 1 000 cards, 17.6 at 3 000,
  versus G6 at 60/60. Sigma.js has no card geometry (points + lines only), so
  it cannot be compared at card fidelity; it stays a point-renderer upper
  bound.
- ~~API contract test~~ — added `service_map_payload_keeps_its_documented_shape` in
  `crates/lidlesseye-server/tests/servicemap.rs`; it pins the map response and the history endpoint replica/container fields.
- Optional: make the main-view edge cards carry protocol labels at low zoom;
  today edge width/opacity are the only metric channels on the canvas.
