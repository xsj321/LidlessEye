# 服务地图视觉设计审查

时间：2026-12-03。渲染：D3 7 + SVG（`web/components/views/service-map/d3-map.tsx`、`d3-neighborhood.tsx`）。
数据：本地 kind 集群 0.4.58，租户 `default`，最近 1 小时；OpenTelemetry demo 在 `otel-demo` 命名空间。

## 截图

主视图（23 workloads / 57 edges，窗口 1h）：

![主视图·暗色](screenshots/main-dark.png)

上下游视图（`otel-demo/frontend-proxy`，底部抽屉，左 1/3 邻居图）：

![邻居视图·暗色](screenshots/neighbor-dark.png)

## 已达成的部分

- 主视图只画 workload 与 external host，容器流量按 workload 对聚合；卡片含名称、
  命名空间、ready/总 pods、健康点（ok/deg/?) 与工作负载类型图标。
- 邻居视图三列（callers / self / callees），self 按 Pod 分组、每容器一行，
  边落在容器端口上；未解析的跳画虚线。
- 边是三次贝塞尔曲线，宽度随连接数，retransmit 虚线；选中与 kind 高亮会把
  无关元素降到 26% 不透明度。
- 滚轮缩放走合成层预览，松手 160ms 后提交，1k/3k 缩放在 60/55 FPS（见
  `benchmarks.md`）。

## 明确未达标

1. **浅色主题不存在。** 当前只有暗色 token；“同一套设计两主题”的要求未完成。
2. **信息密度与排版未达 Datadog/Coroot 级。** 邻居图在 470px 宽的抽屉里要放下
   三列，fit 后卡片文字只有 5–6px，几乎不可读；需要改为“按 100% 可读缩放 +
   滚动/小地图”，或把布局改成紧凑表格化卡片。
3. **主视图 fit 后文字同样偏小。** 24 个 workload 被最长路径分层排成两条高列，
   宽高比失衡，fit 缩放到 0.35 左右；列内换行（每列 6–8 张）和分层压缩未做。
4. **10k workload 缩放 43 FPS**，低于 50 FPS 目标；Canvas 边层/视口裁剪未实现。
5. **peer↔peer 弧线未画**：`projectNeighbor.peerEdges` 有数据，D3 邻居图尚未消费。
6. **缩放/平移控件**在邻居图里没有可见按钮，只能滚轮/拖拽。
7. 边标签只在 hover 时出现，低缩放没有协议 LOD。

## 结论

结构正确性（容器到容器、未解析可见、规范层驱动）已达成；视觉质量只完成
第一版，按验收标准仍未通过。下一步优先级：可读性（布局换行 + 缩放控件 +
浅色主题）> 10k 缩放性能 > 弧线与 LOD。
