// Interface language.
//
// Settings live in localStorage (see settings.ts), so the chosen language is
// stable across reloads but never travels with a shared link — exactly like
// the rest of the tool's behaviour preferences. Translation keys are the
// English source strings themselves: the English dictionary is therefore the
// identity function, and adding a language only means adding one map here.

"use client";

import { useSettings } from "./settings";
import type { Language } from "./settings";

export type { Language } from "./settings";

const ZH: Record<string, string> = {
  // Shell / navigation
  Refresh: "刷新",
  "Skip to main content": "跳到主内容",
  "Reload (R)": "重新加载 (R)",
  Tenant: "租户",
  default: "默认",
  Settings: "设置",
  "Application navigation": "应用导航",
  "Dashboard views": "仪表盘视图",
  "Collapse navigation": "折叠导航",
  "Expand navigation": "展开导航",
  "Service map": "服务地图",
  Overview: "总览",
  Flamegraph: "火焰图",
  Compare: "对比",
  "Top functions": "热点函数",
  "Time series": "时序",
  Labels: "标签",

  // Loading
  "Querying…": "正在查询…",
  "Building the service map…": "正在构建服务地图…",
  Elapsed: "已等待",

  // Toolbar
  Profile: "性能类型",
  "Profile type": "性能类型",
  "Group by": "分组",
  none: "无",
  Range: "范围",
  "Custom range": "自定义范围",
  "Last 5 minutes": "最近 5 分钟",
  "Last 15 minutes": "最近 15 分钟",
  "Last 30 minutes": "最近 30 分钟",
  "Last hour": "最近 1 小时",
  "Last 3 hours": "最近 3 小时",
  "Last 6 hours": "最近 6 小时",
  "Last 12 hours": "最近 12 小时",
  "Last 24 hours": "最近 24 小时",
  "Last 2 days": "最近 2 天",
  "Last 7 days": "最近 7 天",
  "Last 30 days": "最近 30 天",
  Auto: "自动",
  "Auto-refresh (interval set in Settings)": "自动刷新（间隔在设置中调整）",
  "Auto refresh": "自动刷新",
  Apply: "应用",
  "Re-run the query with the current filters": "使用当前筛选条件重新查询",
  "Re-run the query (R)": "重新执行查询 (R)",
  "Controls apply as you change them; this re-runs the query (R)":
    "控件改动即时生效；这里是重新执行当前查询 (R)",
  "grouped by": "按",
  "every service": "全部分组",
  filter: "个筛选",
  filters: "个筛选",
  "no filters": "无筛选",

  sample: "个样本",
  samples: "个样本",
  "Zoom the window in": "放大时间窗口",
  "Zoom the window out": "缩小时间窗口",

  Filters: "筛选",
  "Add filter": "添加筛选",

  // Time bar
  Relative: "相对时间",
  Absolute: "绝对时间",
  "How the time range is chosen": "时间范围选择方式",
  "Choose a relative time range": "选择相对时间范围",
  Minutes: "分钟",
  Hours: "小时",
  Days: "天",
  "Use a value like 45m, 90s or 2h.": "请输入类似 45m、90s 或 2h 的值。",
  absolute: "绝对",
  "ends now": "截至当前",
  From: "开始",
  To: "结束",
  Now: "现在",
  "Absolute range start": "绝对范围开始时间",
  "Absolute range end": "绝对范围结束时间",
  "Move the end of the range to now": "将结束时间设为当前",
  "Pick both ends of the range.": "请选择时间范围的起止时间。",
  "Reset this window to the whole range": "将窗口重置为整个范围",
  Full: "全部",
  "No samples here; data spans": "此处无采样；数据范围为",
  "Use data range": "使用数据范围",
  "Show the histogram": "显示柱状图",
  "Hide the histogram": "隐藏柱状图",
  "Show chart": "显示图表",
  "Hide chart": "隐藏图表",
  "Time range": "时间范围",
  Connections: "连接数",
  "A · Baseline": "A · 基线",
  "B · Comparison": "B · 对比",
  Swap: "交换",
  "no samples": "无样本",
  new: "新增",

  // Settings
  General: "通用",
  "Preferences are stored in this browser. They do not travel with a shared link.":
    "偏好设置保存在此浏览器中，不会随分享链接传递。",
  "Start-up": "启动",
  "Default view": "默认视图",
  "Used only when the URL does not name a view.": "仅当 URL 未指定视图时使用。",
  "Default range": "默认范围",
  "The relative window on a fresh load.": "首次加载时使用的相对时间窗口。",
  "Auto-refresh interval": "自动刷新间隔",
  "How often the current view reloads when auto-refresh is on.":
    "开启自动刷新后，当前视图的刷新频率。",
  "Show connections/s and mean RTT on each edge.": "在每条连线上显示每秒连接数与平均 RTT。",
  "Edge labels": "连线标签",
  "Expand CronJob pods": "展开 CronJob 的 Pod",
  "Label zoom threshold": "标签显示缩放阈值",
  "Labels appear once the map is zoomed past this point.": "地图缩放到此程度后显示标签。",
  Charts: "图表",
  "Flamegraph frame cap": "火焰图帧数上限",
  "Higher caps draw more frames but cost memory.": "上限越高绘制的帧越多，但内存开销更大。",
  "Histogram buckets": "柱状图桶数",
  "Resolution of the time brush above the views.": "上方时间刷的分辨率。",
  "Reset to defaults": "恢复默认",
  Done: "完成",
  Language: "语言",
  "Interface language": "界面语言",
  English: "English",
  Chinese: "简体中文",

  // Service map
  "No service map yet": "尚无服务地图",
  "The map is built by the agent from the pods' TCP tables and stored with the profiles.":
    "服务地图由 Agent 根据 Pod 的 TCP 连接表构建，并与性能数据一同存储。",
  workloads: "工作负载",
  services: "服务",
  edges: "连线",
  "new connections": "新建连接",
  workload: "工作负载",
  external: "外部",
  "all ready": "全部就绪",
  degraded: "降级",
  "no replicas": "无副本",
  "edge labels: new connections/s · mean RTT": "连线标签：每秒新建连接数 · 平均 RTT",
  "Edge legend": "连线图例",
  call: "调用",
  selected: "选中",
  retransmit: "重传",
  outside: "集群外",
  "arrow = direction · width = traffic": "箭头 = 方向 · 线宽 = 流量",
  "clipped to 600 nodes": "已截断至 600 个节点",
  connections: "连接",
  "No traffic in this range": "该时间范围内无流量",
  "The service map is built from the pods' TCP tables on each node. Widen the range, or check that the agent is running with pod metadata enabled.":
    "服务地图来自各节点 Pod 的 TCP 连接表。请扩大时间范围，或检查 Agent 是否已启用 Pod 元数据。",
  // Zone bands, search and viewport controls
  Workloads: "工作负载",
  External: "外部",
  "Find a node": "搜索节点",
  "No node matches": "没有匹配的节点",
  "Clear search": "清空搜索",
  "Zoom in": "放大",
  "Zoom out": "缩小",
  "Fit to view": "适配视图",
  Focus: "聚焦",
  "Focus on the selected node": "聚焦选中的节点",
  "Focus: show only this node's neighbours": "聚焦：只显示该节点的上下游",
  "Exit focus": "退出聚焦",
  "Reset the view": "重置视图",
  "Reset: clear the selection, the search and the focus": "重置：清除选中、搜索和聚焦",
  "drag to pan · scroll to zoom · click a card · / to search":
    "拖动平移 · 滚轮缩放 · 点击卡片 · / 搜索",
  "What the time chart counts": "时间图统计的指标",
  Bytes: "字节",
  Retransmits: "重传",
  bytes: "字节",
  retransmits: "重传",

  // Node panel
  Neighbours: "上下游",
  "Waiting for the neighbourhood": "正在加载上下游",
  "peer answered": "个对端已就绪",
  "peers answered": "个对端已就绪",
  "Drawing once every peer is in": "全部到齐后再开始绘制",
  "Reading the node": "正在读取节点数据",
  "Drawing once the data is in": "数据到齐后再开始绘制",
  "Close panel": "关闭面板",
  "Resize node panel": "调整节点面板宽度",
  "Drag to resize · arrow keys to nudge": "拖动调整宽度 · 方向键微调",
  "Window from the toolbar · the same one the flamegraph uses":
    "时间范围来自工具栏 · 与火焰图使用相同范围",
  SLO: "SLO",
  Instances: "实例",
  CPU: "CPU",
  Memory: "内存",
  Net: "网络",
  DNS: "DNS",
  Profiling: "性能分析",
  ClusterIP: "ClusterIP 服务",

  // Settings: theme and flamegraph palette
  Theme: "主题",
  System: "跟随系统",
  Dark: "深色",
  Light: "浅色",
  "Flamegraph palette": "火焰图配色",
  "Cool (default)": "冷色（默认）",
  Warm: "暖色",
  Monochrome: "单色",
  "High contrast": "高对比度",

  // Time bar
  "Point in time": "时间点",
  "snapshot of the minute before": "前一分钟的快照",

  // Service map: spotlight controls and empty states
  "Fit the whole drawing in": "将整张图适配到视图",
  "Spotlight the workloads": "突出显示工作负载",
  "Spotlight the ClusterIP services": "突出显示 ClusterIP 服务",
  "Spotlight the external destinations": "突出显示外部目标",
  "Nothing to compare": "无内容可对比",
  "Neither window has samples for this profile and filter.":
    "两个时间窗口都没有该性能类型和筛选条件的采样。",
  "Nothing in this range": "该时间范围内没有内容",
  "No stacks matched the selected profile and filters.":
    "没有调用栈匹配所选的性能类型和筛选条件。",

  // Go heap directive (node panel)
  "Go heap": "Go 堆",
  "Go heap profiling": "Go 堆性能分析",
  "Go heap: on": "Go 堆：开",
  "Switch on": "开启",
  "Switching on…": "正在开启…",
  Cancel: "取消",
  "Fold the neighbourhood": "折叠上下游",
  "Show the neighbourhood": "显示上下游",
  "Resize neighbourhood": "调整上下游面板大小",
  "Read this workload's Go heap?": "读取此工作负载的 Go 堆？",
  "Read this workload's Go heap out of the runtime, every flush":
    "每次刷新时从运行时读取此工作负载的 Go 堆",
  "Reading a Go heap asks the runtime for its profile on every flush. The target's scheduler stops for a few milliseconds while the buckets are read, and only Go processes are read.":
    "读取 Go 堆会在每次刷新时向运行时请求其 profile。读取桶数据时目标进程的调度器会暂停几毫秒，并且只读取 Go 进程。",
  "Nothing is injected and the process is not restarted: the runtime already samples allocations, and this reads that profile.":
    "不会注入任何东西，也不会重启进程：运行时本身就在对分配进行采样，这里只是读取该 profile。",
  "Each flush reads the profile once, so the switch costs the target one short pause per flush instead of a permanent hook.":
    "每次刷新只读取一次 profile，因此开启该开关只会让目标在每次刷新时短暂停顿一下，而不会永久挂接。",
  "Alloc and in-use bytes are the runtime's own numbers, scaled by its sampling rate; they are comparable between stacks, not exact totals.":
    "分配字节数和在用字节数来自运行时自身的统计，并按采样率缩放；它们适合在调用栈之间比较，而不是精确总量。",
  "It is off until it is switched on here, and only for this workload. The JVM and native readers were removed: they cost more than they were worth.":
    "在开启之前它一直处于关闭状态，并且只对此工作负载生效。JVM 和原生读取器已被移除：它们的成本高于收益。",

  // Memory view
  Loading: "加载中",
  "Heap profiles": "堆内存分析",
  "Bytes, batches and sampling interval for every workload a heap reader reports on. Go heaps come from the runtime, userspace native allocations from the allocator reader. Bytes are an estimate from the reader's sampling interval, so compare workloads and stacks rather than treating them as exact counters.":
    "每个堆读取器所报告工作负载的字节数、批次数和采样间隔。Go 堆来自运行时，用户态原生分配来自分配器读取器。字节数根据读取器的采样间隔估算，因此请比较工作负载和调用栈，而不要把它们当作精确计数。",
  pods: "Pod",
  processes: "进程",
  "readers active": "个读取器活跃",
  window: "时间窗口",
  "Profiles (L1)": "分析数据（L1）",
  "Filter workloads…": "筛选工作负载…",
  "Filter workloads": "筛选工作负载",
  "Previous page": "上一页",
  Prev: "上一页",
  "Next page": "下一页",
  Next: "下一页",
  Workload: "工作负载",
  Requested: "请求字节",
  "In use": "在用",
  Batches: "批次数",
  Sampling: "采样",
  Reader: "读取器",
  Semantics: "语义",
  Capability: "能力",
  Coverage: "覆盖率",
  "Pod cgroup": "Pod cgroup",
  State: "状态",
  "Last sample": "最近采样",
  saving: "保存中",
  unknown: "未知",
  runtime: "运行时",
  "delta (this window)": "增量（本窗口）",
  "cumulative (since start)": "累计（自启动以来）",
  "not reported": "未报告",
  "reader on": "读取器已开启",
  "reader off": "读取器已关闭",
  "Not sampled yet": "尚未采样",
  "Process memory (L0)": "进程内存（L0）",
  "No workload matches": "没有匹配的工作负载",
  "No workload reports memory in this window. Switch the Go heap on for a Go workload with the switch above, or from the service map, and its heap will show up here.":
    "该时间范围内没有工作负载报告内存。请用上方的开关或从服务地图为 Go 工作负载开启 Go 堆，其堆数据就会显示在这里。",
  "Coverage is reported by the reader inside the target pod: the dynamic processes it found, how many it is attached to, and why it left the rest alone. A workload that is switched on but attached to nothing shows up here instead of hiding behind a plausible number.":
    "覆盖率由目标 Pod 内的读取器报告：它发现的动态进程、已附加到多少个进程，以及为何未处理其余进程。已开启但未附加任何进程的工作负载会显示在这里，而不是隐藏在一个看似合理的数字背后。",
  native: "原生",
  "Not enough samples yet.": "采样点还不够。",
  points: "个点",
  peak: "峰值",
  "solid RSS, dashed PSS, faint cgroup": "实线 RSS，虚线 PSS，淡线 cgroup",
  "The JVM heap dump was removed; only Go heaps are read.":
    "JVM 堆转储已被移除；现在只读取 Go 堆。",
  "Read this workload's Go heap from the runtime. Go workloads only.":
    "从运行时读取此工作负载的 Go 堆。仅支持 Go 工作负载。",
  "Loading processes…": "正在加载进程…",
  "This workload's pods have not reported per-process memory yet.":
    "此工作负载的 Pod 尚未报告按进程的内存数据。",
  "Could not load per-process memory": "无法加载按进程的内存数据",
  "smaller processes not listed": "个更小的进程未列出",
  Process: "进程",
  "Private dirty": "私有脏页",

  // Labels view
  "Filter values…": "筛选值…",
  "Filter label values": "筛选标签值",
  value: "个值",
  values: "个值",
  for: "属于",
  "Click a value to add it to the selector.": "点击一个值即可将其添加到筛选器。",
  "No labels in this window.": "该时间范围内没有标签。",
  "No labels in this window": "该时间范围内没有标签",
  Value: "值",
  Total: "总数",
  Filter: "筛选",
  "No values.": "没有值。",

  // SQL view
  SQL: "SQL",
  "SQL insights": "SQL 洞察",
  "Observed MySQL and PostgreSQL statements in the cluster.":
    "集群中观测到的 MySQL 与 PostgreSQL 语句。",
  Live: "实时",
  "Live refresh": "实时刷新",
  "Live refresh every 3 seconds": "每 3 秒实时刷新",
  "Paused — press Refresh to query again": "已暂停 — 按“刷新”重新查询",
  "Updated": "已更新",
  "SQL statements": "SQL 语句",
  "Observed calls": "观测调用",
  "Calls/s": "调用/秒",
  "From kernel-observed statements": "来自内核观测到的语句",
  "Observed calls per second": "每秒观测调用数",
  "Distinct statement digests": "不同语句指纹数",
  "Clients": "客户端",
  "Servers": "服务端",
  "Distinct clients issuing SQL": "发出 SQL 的不同客户端",
  "Distinct servers receiving SQL": "接收 SQL 的不同服务端",

  Caller: "调用方",
  Receiver: "接收方",
  container: "容器",
  "SQL activity": "SQL 活动",
  "Observed calls per bucket across the window": "窗口内每个时间桶的观测调用",
  "Hover a coloured segment to see the SQL statement.":
    "悬停在彩色分段上可查看对应 SQL 语句。",
  "Chart mode": "图表模式",
  Counts: "调用数",
  "100%": "100%",
  "Observed calls stacked by SQL digest over the selected window":
    "所选时间窗口内按 SQL 指纹堆叠的观测调用",
  "Search SQL text or digest": "搜索 SQL 文本或指纹",
  "Search SQL": "搜索 SQL",
  "All protocols": "全部协议",
  "All clients": "全部客户端",
  "All servers": "全部服务端",
  "Clear filters": "清除筛选",
  "No SQL matches these filters.": "没有符合筛选条件的 SQL。",
  "Try a different search term or clear the filters.":
    "请尝试其他搜索词或清除筛选条件。",
  "Other SQL statements": "其他 SQL 语句",
  Other: "其他",
  calls: "次调用",
  "Top SQL": "热点 SQL",
  "Ranked by observed calls in the window": "按窗口内观测调用数排序",
  digests: "个指纹",
  "SQL detail": "SQL 详情",
  "Representative statement and bucket trend": "代表性语句与时间桶趋势",
  "Share": "占比",
  "Last seen": "最近出现",
  "Protocol": "协议",
  "Calls": "调用数",
  "Server": "服务端",
  "Recent statements": "最近语句",
  "Latest observations as they cross the cluster": "最近穿越集群的观测语句",
  "Time bucket": "时间桶",
  "No SQL observed in this window.": "该时间窗口内未观测到 SQL。",
  "Make sure the agent is running on a node with MySQL or PostgreSQL traffic, then widen the window or wait for the next bucket.":
    "请确认 Agent 运行在存在 MySQL 或 PostgreSQL 流量的节点上，然后扩大时间范围或等待下一个时间桶。",
  "Loading SQL insights…": "正在加载 SQL 洞察…",
  "Retry": "重试",
  "Select a SQL statement to inspect its activity.": "选择一条 SQL 语句查看其活动趋势。",
  "No recent statements in this window.": "该时间窗口内没有最近语句。",
  "Observed calls over the selected window": "所选时间窗口内的观测调用",
  "rows": "行",
  "Initiating clients": "发起客户端",
  "No client attribution in this window.": "该时间窗口内没有客户端归属信息。",
  "SQL sent by this client": "此客户端发出的 SQL",
  "SQL received by this server": "此服务端接收的 SQL",
  "SQL related to this node": "与该节点相关的 SQL",
  "Open SQL view": "打开 SQL 视图",
  "No SQL observed for this node.": "未观测到与该节点相关的 SQL。",
  "Traffic shows up when this node runs a MySQL or PostgreSQL driver or serves one of those databases.":
    "当该节点运行 MySQL 或 PostgreSQL 驱动，或作为这类数据库的服务端时，就会出现流量。",
  Statements: "语句数",
  clients: "个客户端",
  servers: "个服务端",
  Open: "打开",
  "Every statement is anchored to this node. Open one in the SQL view to see its full detail and follow an endpoint back to the map.":
    "每条语句都绑定到该节点。在 SQL 视图中打开一条语句即可查看完整详情，并通过端点返回服务地图。",
};

/** Translate one source string; unknown keys fall back to the English source. */
export function translate(key: string, language: Language): string {
  return language === "zh" ? (ZH[key] ?? key) : key;
}

/** Reusable translator bound to the preference stored in localStorage. */
export function useT(): (key: string) => string {
  const { language } = useSettings();
  return (key: string) => translate(key, language);
}
