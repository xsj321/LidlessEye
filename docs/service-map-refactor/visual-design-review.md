# 服务地图视觉设计审查

时间：2026-12-03，0.4.58 + 主题 + 边路由 + 邻居列折叠。渲染：D3 7 + SVG。
数据：本地 kind 集群，租户 `default`，最近 1 小时，含 OpenTelemetry demo。

## 截图

主视图 · 暗色（正交分道边路由，无压卡线）：

![主视图·暗色](screenshots/main-dark.png)

主视图 · 浅色：

![主视图·浅色](screenshots/main-light.png)

上下游视图 · 暗色（三列，callers/callees 可折叠）：

![邻居视图·暗色](screenshots/neighbor-dark.png)

上下游视图 · 浅色：

![邻居视图·浅色](screenshots/neighbor-light.png)

## 已完成

- 浅色/暗色 token 主题，设置内即时切换。
- 主视图 6 行分块、fit≈0.9；正交槽道 + lane 分道的边路由，回边下方绕行。
- 邻居视图 90% 默认比例 + 缩放控件；callers/callees 头部按钮可折叠/展开列，
  折叠后 self 列回到 x=0，画布宽度随之收缩。
- 容器到容器端口、未解析虚线、主题化端口/边/文字。

## 仍未达标

1. **默认仍三列**：折叠是手动操作；470px 抽屉打开时仍只完整显示 self 列。
2. **10k workload 缩放 43 FPS**（目标 50）；Canvas 边层/视口裁剪未实现。
3. **peer↔peer 弧线** 未绘制；边标签只有 hover 全量，低缩放无 LOD。
4. **大扇出 lane 上限 18**，30+ 条边同槽道会重叠，需要分组或换行。
5. **30 分钟稳定性** 未跑；服务端 2Gi 在 demo 流量下 OOM（本地已提到 4Gi）。

## 结论

结构、容器归属、未解析表达、主题与边路由都到位；空间利用（折叠可用但默认不折叠）
和大规模性能/稳定性仍是主要缺口。

## Round 6 update — hover numbers, layered packing, readable fit

Changes in this round:

- **Edge hover** — `data-edge` groups now report protocol, connection count, bytes and RTT in a small popover (`map-edge-tip`). The listener is delegated on the SVG so routed L-shapes produce a hit anywhere on the stroke, not just near the geometric centre.
- **Layer packing** — `layoutNodes` now wraps each DAG level into six-row columns and starts the next level after the widest chunk. Small graphs flow left-to-right (`c → a → b → external`); large ones keep their layer order instead of collapsing into one tall column.
- **Readable default zoom** — fitting a 20+ card graph exactly produced ~0.35 zoom with unreadable text. The fit now clamps at `0.72`, opens on the left edge of the graph and lets the reader pan; the wheel still zooms from 8 % to 135 %.

Verified: `tsc --noEmit` clean, Playwright **16 passed / 3 skipped**, `next build` 6.0 s. Screenshots `main-dark.png`, `main-light.png`, `neighbor-dark.png`, `neighbor-light.png` regenerated from the OTel demo data (36 workloads, 59 edges).

Still open: 10k zoom is ~43 FPS (Canvas edge layer planned), lane bundles can crowd past ~9 edges per gutter, peer↔peer arcs in the neighbourhood are not drawn yet, and the 30-minute stability run has not been executed.

## Round 7 update — peer arcs and a centred neighbourhood

- The neighbourhood now draws same-column peer traffic as arcs in the gutter: every pair of caller cards (or callee cards) connected by any canonical edge becomes one aggregated arc outside the column, sorted by connection count, capped at 12. Unresolved pairs stay dashed. The data is exposed as `[data-arc]` with `data-from`/`data-to`.
- The default transform centres the whole three-column layout instead of the self column, so both side columns are reachable by panning when the pane is narrower than the graph (self column stays centred for wide layouts).
- Verified: `tsc` 0, Playwright **16 passed / 3 skipped**, `next build` 6.3 s. The OTel demo traffic has no peer-to-peer pairs in the probed window, so the arcs have not been exercised by real data yet; the mock suite covers card/edge/port rendering and the fold toggles.

## Round 10 - gutter lanes and stability

- `CARD.gapX` 104 -> 120 and the forward-edge lane formula
  `min(sx + 24 + min(lane, 24) * 3, tx - 20)` give each column gutter
  room for up to ~30 distinct lanes; at 22 workloads the gutter between
  the first two columns carries 25 lanes without overlapping.
- Main view opens at the 0.72 readable floor from the left edge; at 1440 px
  the right-most column is clipped and reaches by pan/zoom. Cards, health
  state, traffic width and external styling are legible at that scale.
- 30-minute stability run: see `benchmarks.md` notes after the run completes
  (FPS/heap/errors sampled every 30 s on the live OTel demo data).
## Final state (0.4.59)

Screenshots in this folder are captured from the live OTel demo data
(`otel-demo` namespace, ~36 workloads) through the dev proxy.

- Main view: layered left-to-right flow, six-row level packing, orthogonal
  gutter lanes, readable 0.72 zoom floor, hover tooltip, focus lens,
  kind spotlight, light/dark tokens.
- Neighbour view: three columns (callers / self / callees), one card per pod,
  one row per container, container ports, dashed unresolved hops, side-column
  fold buttons.
- Performance (measured, SwiftShader, no GPU): 1k/3k zoom and pan 50-60 FPS;
  10k idle 60.3, zoom 60.2, pan 60.0 with the Canvas hybrid layer; 30-minute
  stability 60 FPS, heap 77.6 -> 64.8 MB, 0 errors.

Known limitations, stated rather than hidden:
1. Above 1500 cards the map paints into a canvas, so node-level DOM selection
   and keyboard focus are not available for those cards (search still centres).
2. Peer-to-peer arcs are implemented but the live OTel dataset has no
   peer-to-peer traffic to exercise them.
3. Cards truncate long Kubernetes node names; the full id is in the tooltip.
4. The 470 px sheet still needs horizontal panning for three neighbour columns
   (fold buttons shrink it to two or one).

## Final state (0.4.60)

- Neighbour view adapts to the pane: full three columns at >= 815 px, compact
  three columns at 560-815 px, and a two-column narrow mode below 560 px with a
  callers/callees switch. At 470 px the graph is drawn at ~0.9 scale and needs
  no horizontal scroll.
- The Canvas hybrid now answers pointer clicks/hovers and exposes a roving
  keyboard focus (arrows, Enter, Escape) with a polite live region, so the
  DOM-selection limitation above is closed for hybrid maps.
- Neighbour selection maps card and container-row clicks back to the owning
  workload; the caller column no longer loses endpoints that share a container
  name with the focus.
- Still true: long Kubernetes names truncate on cards (full id in the tooltip);
  the live OTel dataset has no peer-to-peer pairs, so gutter arcs are exercised
  by the mock fixture rather than production traffic.
