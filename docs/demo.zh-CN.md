# 仪表盘功能演示

[English](demo.md) · [使用指南](USAGE.zh-CN.md) · [README](../README.zh-CN.md)

Crystal 截图来自连接本地开发集群的生产界面。协议悬停截图使用 `shop-demo` 合成数据。界面中的数值和资源名随租户和时间范围变化。

## 启动演示

在仓库根目录运行 `./scripts/demo.sh`，打开输出的地址。需要 Docker。脚本会创建临时容器并写入性能数据。要获得截图中的服务地图，可对运行中的服务执行 `node scripts/seed-ecommerce.mjs --hours 1 --window 600 --no-verify`，然后选择 `shop-demo` 租户。使用 `./scripts/demo.sh --stop` 停止演示。

## 探索服务地图

选择时间范围，使用 **Find a node** 搜索工作负载。滚动缩放，拖动平移，使用 **Fit to view** 适配全图。选中节点或打开邻域，可以查看上下游以及 SLO、副本、CPU、内存、网络、DNS、SQL 和性能分析选项卡。实际内容取决于采集数据和时间范围。

打开 **Show chart** 可以缩小时间范围。在图上拖动以创建选区，拖动手柄以调整两端，或拖动选区内部以平移。点 **Full** 恢复全部时间范围。

![Crystal 服务地图与液态玻璃时间选区](images/crystal-service-map.png)

## 查看连接协议

将指针移到连线上，可查看协议、两端资源类型、每秒新建连接数和可用的 RTT。当前主题色突出正在查看的连线。缺少协议时显示 TCP。

![协议悬停与连接指标](images/map-protocol.png)

## 查看概览与性能分析

打开 **Overview** 查看采集与 Agent 状态。使用 **Flamegraph** 搜索调用帧并缩放调用栈，或通过 **Top functions** 和 **Time series** 查看聚合活动。**SQL** 页面展示已采集到的语句。

![Crystal 概览中的采集指标与液态玻璃自动刷新开关](images/crystal-overview.png)

在 **Settings** 中可以选择 Ocean Blue、Mint Green、Rose Pink 或 Graphite Amber，并设置浅色、深色或跟随系统。

更多筛选、时间选择和性能分析操作见[使用指南](USAGE.zh-CN.md)。
