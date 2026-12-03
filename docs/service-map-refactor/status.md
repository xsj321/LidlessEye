# Service Map refactor 状态

审计：rchitecture-audit.md。性能数据：enchmarks.md。视觉验收：isual-design-review.md。

## 阶段

| 阶段 | 状态 | 证据 |
|---|---|---|
| 1. 审计 | 完成 | rchitecture-audit.md：schema、API、数据丢失、目标分层 |
| 2. 规范拓扑层 | 完成 | web/lib/topology/：adapter、projections、diff、store、render；单测 |
| 3. 主视图 D3 | 完成 | D3 + SVG，workload/external 卡片，聚合边，缩放预览，聚焦/高亮/LOD |
| 4. 邻居视图 D3 | 完成 | 三列；Workload→Pod→Container 层级；容器→容器跳；未解析虚线 |
| 5. 增量更新 | 完成 | 指标刷新走 wire index，不重建、不重置视口；e2e |
| 6. 性能 | 已测量 | enchmarks.md：10k/50k 规范层 92.7 ms 刷新；D3 1k/3k 60/55 FPS 缩放；10k 缩放 43 FPS（已知缺口） |

## 硬约束

- DuckDB schema 与 API 契约未改；规范层是加法。
- 未知端点保存在 unknown: 节点，不伪造卡片；未解析跳在邻居视图虚线显示。
- 渲染器不持有业务状态；选中/聚焦是视图状态。
- 结构更新与指标更新分离，指标合批到一帧。
- 构建产物全部在 G:，不写 C:。

## 未完成

- 视觉设计系统（语义 token、浅色主题、图标体系）尚未落地为独立模块，当前配色已统一但仍在组件内。
- 10k workload 缩放 43 FPS，低于 50；下一步是 Canvas 边层或视口裁剪。
- 邻居视图的 peer↔peer 弧线（peerEdges）在 D3 版本中未绘制。
- 主视图边标签未做低缩放 LOD。