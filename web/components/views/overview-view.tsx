"use client";

import { GlassCard } from "@/components/liquid-glass/glass-card";
import { Badge } from "@/components/ui/badge";
import { QueryProgress } from "@/components/ui/query-progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatBytes, formatCount, formatLabels, formatRelative, formatTimestamp, formatValue } from "@/lib/format";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "–";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** `1 report ingested` / `2 reports ingested`, without an "s" on the first. */
function plural(count: number, one: string, many: string) {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

function OverviewPanel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <GlassCard
      surface="liquid"
      tint={0.76}
      blur={16}
      className={cn("overview-glass-panel glass-raised rounded-2xl [--glass-tint:var(--material-base)]", className)}
      {...props}
    />
  );
}

function OverviewMetric({
  label,
  value,
  detail,
  virtual,
  testId,
}: {
  label: string;
  value: string;
  detail: string;
  virtual?: boolean;
  testId?: string;
}) {
  return (
    <OverviewPanel data-testid={testId} className="px-4 py-3">
      <dl className="grid content-start gap-1">
        <dt className="flex min-h-5 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 break-words">{label}</span>
          {virtual && <Badge variant="outline" className="glass-status">virtual</Badge>}
        </dt>
        <dd className="min-w-0 break-words text-[22px] leading-tight font-semibold tabular-nums text-foreground">
          {value}
        </dd>
        {detail && <dd className="text-xs text-muted-foreground">{detail}</dd>}
      </dl>
    </OverviewPanel>
  );
}

function OverviewTable({
  title,
  summary,
  children,
  testId,
}: {
  title: string;
  summary: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <section data-testid={testId} className="overview-glass-panel glass-raised overflow-hidden rounded-2xl" aria-label={title}>
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="text-xs text-muted-foreground">{summary}</span>
      </header>
      <Table embedded scrollLabel={title} className="border-t">
        {children}
      </Table>
    </section>
  );
}

export function OverviewView() {
  const { overview } = useDashboard();
  if (!overview) return <QueryProgress height={420} />;

  const { stats, types, series } = overview;
  const store = stats.store ?? {};

  // One row per node that reported anything in the window. The agent stamps
  // every profile with its hostname, so the label map is the fleet list; a node
  // that fell silent is exactly what an operator needs to see after a rollout.
  const agents = new Map<string, { last: number; series: number }>();
  let newest = 0;
  for (const row of series) {
    newest = Math.max(newest, row.end_ns ?? 0);
    const name = row.labels?.node;
    if (!name) continue;
    const current = agents.get(name) ?? { last: 0, series: 0 };
    agents.set(name, {
      last: Math.max(current.last, row.end_ns ?? 0),
      series: current.series + 1,
    });
  }
  const agentRows = [...agents.entries()]
    .map(([name, value]) => ({ name, ...value }))
    .sort((a, b) => b.last - a.last);

  const cards: Array<{ k: string; v: string; s: string }> = [
    {
      k: "Uptime",
      v: formatUptime(stats.uptime_seconds ?? 0),
      s: `version ${stats.version ?? "?"}`,
    },
    { k: "Batches", v: formatCount(store.batch_count ?? 0), s: formatBytes(store.total_bytes ?? 0) },
    {
      k: "Series",
      v: formatCount(stats.series ?? 0),
      s: plural(stats.ingest_reports ?? 0, "report ingested", "reports ingested"),
    },
    {
      k: "Samples ingested",
      v: formatCount(stats.ingest_samples ?? 0),
      s: plural(stats.queries ?? 0, "query served", "queries served"),
    },
    {
      k: "Oldest data",
      v: store.earliest_ns ? formatRelative(store.earliest_ns) : "–",
      s: store.latest_ns ? `newest ${formatRelative(store.latest_ns)}` : "",
    },
  ];

  return (
    <div className="space-y-3">
      <div className="overview-metric-grid" role="group" aria-label="Collector metrics">
        {cards.map((card) => (
          <OverviewMetric key={card.k} label={card.k} value={card.v} detail={card.s} testId="overview-card" />
        ))}
      </div>

      {types.length ? (
        <div className="overview-metric-grid" role="group" aria-label="Profile totals">
          {types.map((type) => (
            <OverviewMetric
              key={type.name}
              label={type.name}
              value={formatValue(type.total_value, type.unit)}
              detail={`${type.batch_count} batches · ${type.unit}`}
              virtual={type.virtual}
            />
          ))}
        </div>
      ) : null}

      {agentRows.length ? (
        <OverviewTable
          title="Agents"
          summary={`${agentRows.length} node${agentRows.length === 1 ? "" : "s"} reported in this range`}
          testId="overview-agents"
        >
          <TableHeader>
            <TableRow>
              <TableHead>Node</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Series</TableHead>
              <TableHead className="text-right">Last report</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agentRows.map((agent) => {
              // "Live" is relative to the newest row in the range, not to the
              // wall clock: looking at yesterday's window must not label a
              // healthy fleet as silent.
              const live = newest - agent.last < 120_000_000_000;
              return (
                <TableRow key={agent.name} data-testid="overview-agent">
                  <TableCell className="font-mono text-xs">{agent.name}</TableCell>
                  <TableCell>
                    <Badge variant="outline" className={cn("glass-status", live && "glass-status-live")}>
                      {live ? "live" : "stale"}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{formatCount(agent.series)}</TableCell>
                  <TableCell className="text-right text-[11px] whitespace-nowrap text-muted-foreground">
                    {formatRelative(agent.last)}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </OverviewTable>
      ) : null}

      <OverviewTable title="Series" summary={`${series.length} combinations in the selected range`}>
        <TableHeader>
          <TableRow>
            <TableHead>Service</TableHead>
            <TableHead>Profile</TableHead>
            <TableHead>Labels</TableHead>
            <TableHead className="text-right">Value</TableHead>
            <TableHead className="text-right">Batches</TableHead>
            <TableHead>Range</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {series.map((row, index) => (
            <TableRow key={`${row.service_name}-${row.profile_type}-${index}`}>
              <TableCell className="text-xs">{row.service_name}</TableCell>
              <TableCell className="font-mono text-xs">{row.profile_type}</TableCell>
              <TableCell className="max-w-[280px] truncate font-mono text-[11px] text-muted-foreground">
                {formatLabels(row.labels) || "–"}
              </TableCell>
              <TableCell className="text-right font-mono text-xs">
                {formatCount(row.total_value)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs">
                {formatCount(row.batch_count)}
              </TableCell>
              <TableCell className="text-[11px] whitespace-nowrap text-muted-foreground">
                {formatTimestamp(row.start_ns)} → {formatTimestamp(row.end_ns)}
              </TableCell>
            </TableRow>
          ))}
          {!series.length ? (
            <TableRow>
              <TableCell colSpan={6} className="h-24 text-center text-xs text-muted-foreground">
                No series yet.
              </TableCell>
            </TableRow>
          ) : null}
        </TableBody>
      </OverviewTable>
    </div>
  );
}
