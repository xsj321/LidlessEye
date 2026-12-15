# Service Map 重构状态

- 审计：`architecture-audit.md`
- 性能：`benchmarks.md`
- 视觉验收：`visual-design-review.md`（含截图）

## 阶段

| 阶段 | 状态 | 证据 |
|---|---|---|
| 1. 审计 | 完成 | `architecture-audit.md`：schema、API、数据丢失点、目标分层 |
| 2. 规范拓扑层 | 完成 | `web/lib/topology/`：adapter、projections、diff、store、render；单测 8 |
| 3. 主视图 D3 | 完成 | D3 + SVG；workload/external 卡片；聚合边；缩放预览；聚焦/高亮/LOD |
| 4. 邻居视图 D3 | 完成 | 三列；Workload→Pod→Container；容器→容器跳；未解析虚线 |
| 5. 增量更新 | 完成 | `applyWireMetrics` + wire index，指标刷新不重建、不重置视口 |
| 6. 性能 | 已测量 | 规范层 10k/50k 刷新 92.7 ms；D3 1k/3k 缩放 60/55 FPS；10k 缩放 43 FPS（缺口） |
| 7. 视觉系统 | 完成 | 浅/暗双主题、token、hover/键盘焦点、宽度自适应邻居密度（0.4.60） |

## 剩余

- peer↔peer 弧线：已实现并由 fixture e2e 覆盖；live OTel 数据没有 peer 流量。
- 长 Kubernetes 名称：中段截断保留部署哈希后缀，悬停用原生 tooltip 显示全名（0.4.61）。
- 服务端内存：OTel demo 下 2Gi 会 OOMKilled，本地 limit 提到 4Gi。

## Round 14 checkpoint (0.4.59 live)

- Main view: layered flow, gutter lanes, hover tooltip, spotlight, focus lens, light/dark tokens, Canvas hybrid above 1500 cards.
- Neighbour view: canonical projection, per-pod cards, per-container ports, dashed unresolved hops, side-column fold.
- Tests: Playwright 16 e2e (+3 gated benches), 8 topology unit tests, Rust servicemap contract test in CI.
- Measured: 1k/3k 50-60 FPS; 10k 60/60/60; 30 min stability 60 FPS, heap flat.
- Known gaps: neighbour three columns need pan in a 470 px pane; Canvas mode has no node-level DOM selection; peer arcs have no live traffic in the demo dataset; view-state preservation across Main<->Neighbour has no automated test yet.

## Round 15 checkpoint (0.4.60)

- Neighbour view: width-driven density (full >= 815 px, compact 560-815 px, narrow below 560 px). Narrow mode shows one side at a time and switches callers/callees; the 470 px pane fits without horizontal panning.
- Canvas hybrid: pointer hit-testing for click and hover; keyboard roving focus (arrows/Enter/Escape) with a live region; `__d3Map.transform()` / `keyboardFocused()` exposed to tests.
- Selection: clicking a neighbour card or a container row now selects the owning workload. The old handlers read d3's `__data__`, which React-rendered cards never had.
- Caller column: endpoint classification no longer treats every container named "app" as part of the focus workload; the callers of `shop/a` are back.
- Tests: Playwright 20 in `dashboard.spec.ts` (five new service-map cases: peer arc, view-state, narrow pane, hybrid pointer, hybrid keyboard), typecheck clean.
- Still open: live OTel traffic has no peer-to-peer pairs (fixtures cover the arc), and long Kubernetes names still truncate on cards.

## Round 16 checkpoint (0.4.61)

- Long names: middle truncation keeps the deployment hash tail on SVG, Canvas and neighbourhood labels; `middleTruncate` replaced the tail-dropping helper. Full names are exposed through `<title>` tooltips on cards, container rows, search hits, the selected node and the sheet header.
- Canvas hybrid labels now use the real `labelText`/`metaText` clipped to the card rect instead of the pod segment; the card still shows title above k=0.5 and meta above k=0.75.
- Tests: new Playwright case "long node names keep their tail and expose the full name" (`checkoutservice-canary-v2-7d9f8b6c4-mn2xk`); full dashboard suite 20 passed, whole e2e 22 passed + 3 gated benches, build clean.

## Round 17 checkpoint (0.4.62)

- Service map and neighbourhood reverted to the 0.4.49 hand-built SVG/Canvas renderer (graph-canvas/edge-layer/neighborhood); D3 and AntV G6 renderers and their dependencies removed.
- Tests restored to the 0.4.49 e2e set: 12 passed, 3 gated benches skipped; topology unit 8 passed, 1 skipped; typecheck and build clean; bundle 356 kB.
- Not in this renderer: canonical-topology density modes, Canvas hybrid, keyboard proxy, long-name truncation.

## Round 18 checkpoint (0.4.63)

- Every caller/callee is drawn; the six-peer column cap and its "+n more" footnote are gone. Tall columns fit their width, pan and zoom keep off-screen cards reachable, and an overflow note explains it.
- New Playwright case "a tall caller column draws every peer, not just the first six" (eight extra callers, checks the eighth card is attached). Dashboard suite 12 passed.

## Round 19 checkpoint (0.4.64)

- Flicker: the node sheet waited on nothing. Neighbour histories landed one at a time, each grew a card's pod rows, moved the column, and re-measured every edge endpoint against a layout that had already changed — so the drawing jumped and some hops were drawn toward a card that had moved (the "wrong arrows"). The neighbourhood now mounts once, after every peer has settled, and the ECharts panels mount once on `data.ready`.
- Waiting state: `NeighbourProgress` and `PanelProgress` show a determinate bar (`components/ui/progress.tsx`, Radix) with the fraction of peers or payloads that answered, plus one line saying the drawing starts when the data is in.
- Loop: a peer that answered with no pods stayed "missing", so each settled answer re-ran the effect and issued the same query again. `neighbourSettled` now records the answer whether or not it had instances, and resets when the node changes.
- Charts: `Chart` compares a JSON signature of the option before calling `setOption`, so the option rebuilt on every parent render no longer re-applies (and re-animates) the series.
- Tests: new Playwright case "the panel waits for its payloads before it draws anything" (holds history/timeseries behind a gate, asserts the bars and the absence of cards/charts, then releases). Dashboard 12 passed + wide map, whole e2e 14 passed, typecheck clean.

## Round 20 checkpoint (0.4.65)

- Map reuse: `lib/service-map-cache.ts` keeps up to four rendered payloads in memory per tab, keyed by tenant plus the configured time window. Switching views reuses the payload until the window or tenant changes; Refresh, `R`, the toolbar retry, the debug handle and the auto-refresh tick force a fresh read and replace the entry. Leaving the map no longer waits for a late answer that redraws the layout.
- Orphans: nodes with no edge are filtered out of `ServiceGraph`'s drawing (the backend keeps them; a payload with no edges at all keeps its nodes). The filtered set feeds layout, cards and edge rendering.
- Neighbour reads: a bounded worker pool fetches at most six peers at a time instead of strictly serially. Settled and in-flight ids live in refs, so progress updates no longer re-run the effect or restart the pool; a failed peer settles without holding the drawing back.
- Sheet: the collapsed neighbourhood expand control is a slim rail at the far left of the sheet body, with the header toggle gone in that state.
- Tests: new Playwright cases "a node with no edges is left out of the drawing", "the neighbourhood reads peers concurrently without an unbounded burst" and "switching views reuses the cached service map until the range changes"; the fold test now asserts the rail sits at the sheet's left edge. Dashboard 16 passed + wide map, whole e2e 17 passed (2 gated benches skipped), typecheck, topology unit and production build clean.
