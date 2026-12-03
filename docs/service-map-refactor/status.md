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
| 7. 视觉系统 | 进行中 | 浅/暗双主题、token、截图；缺口：边避让、邻居横向空间 |

## 下一轮待办

1. 邻居视图：列折叠或紧凑卡，消除横向滚动。
2. 主视图：边避让卡片（分层 routing）。
3. 10k 缩放 ≥ 50 FPS：Canvas 边层 / 视口裁剪。
4. peer↔peer 弧线；边标签 LOD。
5. 30 分钟稳定性 + 稠密/稀疏截图。
- 边路由：列间槽道 + lane 分道，回边绕行（消除穿卡）— 已完成
- 邻居视图列折叠 / 紧凑卡 — 未完成
- 10k 缩放 Canvas 边层 — 未完成
- 服务端内存：OTel demo 下 2Gi 会 OOMKilled，本地 limit 提到 4Gi
- 邻居视图 callers/callees 列折叠（手动）— 已完成
- 邻居默认三列空间 — 部分
- 大扇出 lane 分组 — 未完成
- 30 分钟稳定性 — 未完成

## Round 14 checkpoint (0.4.59 live)

- Main view: layered flow, gutter lanes, hover tooltip, spotlight, focus lens, light/dark tokens, Canvas hybrid above 1500 cards.
- Neighbour view: canonical projection, per-pod cards, per-container ports, dashed unresolved hops, side-column fold.
- Tests: Playwright 16 e2e (+3 gated benches), 8 topology unit tests, Rust servicemap contract test in CI.
- Measured: 1k/3k 50-60 FPS; 10k 60/60/60; 30 min stability 60 FPS, heap flat.
- Known gaps: neighbour three columns need pan in a 470 px pane; Canvas mode has no node-level DOM selection; peer arcs have no live traffic in the demo dataset; view-state preservation across Main<->Neighbour has no automated test yet.
