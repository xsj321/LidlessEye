# 服务地图视觉设计审查

时间：2026-12-03，0.4.58 + 主题/可读性迭代。渲染：D3 7 + SVG。
数据：本地 kind 集群，租户 `default`，最近 1 小时，含 OpenTelemetry demo。

## 截图

主视图 · 暗色（23 workloads / 57 edges，6 行网格，fit ≈ 90%）：

![主视图·暗色](screenshots/main-dark.png)

主视图 · 浅色（同一窗口，主题随设置切换）：

![主视图·浅色](screenshots/main-light.png)

上下游视图 · 暗色（`otel-demo/frontend-proxy`，抽屉左 1/3，默认 90%）：

![邻居视图·暗色](screenshots/neighbor-dark.png)

上下游视图 · 浅色：

![邻居视图·浅色](screenshots/neighbor-light.png)

## 本轮完成

- **浅色主题**：`:root` / `.dark` 双 token 块，D3 卡片、边、网格、文字、端口全部走
  `var(--card)` / `var(--border)` / `var(--edge)` / `var(--foreground)` 等 token；
  设置 → Theme（System/Dark/Light）即时切换，OS 偏好通过 `matchMedia` 跟随。
- **主视图可读**：分层后按 6 行打块，24 个节点 fit ≈ 0.9；外主机独立卡片。
- **邻居视图可读**：默认 90%（低于 0.9 时以 90% 平移查看），`− / + / fit` 控件，self 列居中。
- **容器到容器**：邻居行双端口（in/out），wire id 解析，未解析跳虚线半透明。
- 自动化：主题切换 e2e、13 个 dashboard 用例、宽图/幽灵端点/容器端口均有断言。

## 仍未达标

1. **邻居视图横向空间**：三列总宽 848px，抽屉 470px，左右列需平移；需要列折叠/紧凑卡。
2. **主视图边穿卡**：网格布局不避让节点，密集处在卡片上压线；需要边路由或分层避让。
3. **10k workload 缩放 43 FPS**（目标 50）；Canvas 边层/视口裁剪未实现。
4. **peer↔peer 弧线** 未绘制；边标签只有 hover 全量，低缩放无 LOD。
5. **稳定性 30 分钟** 未跑；大规模截图（稠密/稀疏）只有当前 24 节点规模。

## 结论

浅色/暗色、主/邻居视图在真实数据下都可读，交互与容器归属正确；距离
Datadog/Coroot 级视觉仍有 1、2 两项（空间利用与边避让）与大规模性能缺口。
