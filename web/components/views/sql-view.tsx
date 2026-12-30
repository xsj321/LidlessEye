"use client";

// SQL insights — a live view of the statements crossing the cluster.
//
// The rows are kernel observations from the agent, not database-side execution
// counters: the page exists to answer "what is running now, what is hot, and
// which endpoint is sending it" while it is happening. The view owns its own
// window and polling controls so it never triggers the profile query the other
// pages use.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Database,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";

import { GlassBadge } from "@/components/liquid-glass/glass-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassButtonGroup, GlassButtonGroupItem } from "@/components/liquid-glass/glass-button-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api, isSupersededError } from "@/lib/api";
import { formatClock, formatCount, formatPercent } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import type {
  SqlHot,
  SqlInsightsPayload,
  SqlRecent,
  SqlStackEndpoint,
  SqlStackSeries,
} from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

import { StackedBarChart, TimeChart } from "./service-map/charts";
import type { StackedBarSeries } from "./service-map/charts";

const SQL_COLORS = [
  "#5b9cf6",
  "#f59e0b",
  "#34d399",
  "#a78bfa",
  "#f472b6",
  "#22d3ee",
  "#fb923c",
  "#a3e635",
];
const OTHER_COLOR = "#64748b";

const RANGES = [
  { minutes: 5, label: "Last 5 minutes" },
  { minutes: 15, label: "Last 15 minutes" },
  { minutes: 60, label: "Last hour" },
  { minutes: 360, label: "Last 6 hours" },
  { minutes: 1440, label: "Last 24 hours" },
] as const;

const POLL_MS = 3_000;

function formatRate(rate: number): string {
  if (!Number.isFinite(rate)) return "–";
  if (Math.abs(rate) >= 1000) return formatCount(rate);
  if (Math.abs(rate) >= 10) return rate.toFixed(0);
  if (Math.abs(rate) >= 1) return rate.toFixed(1);
  return rate.toFixed(2);
}

function endpointDetail(pod: string, container: string): string {
  return [pod, container].filter(Boolean).join(" · ");
}

function Metric({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="glass-metric px-4 py-3">
      <div className="truncate text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </div>
      <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums">{value}</div>
      {hint ? (
        <div className="truncate text-xs text-muted-foreground" title={hint}>
          {hint}
        </div>
      ) : null}
    </div>
  );
}

function EndpointCell({
  name,
  pod,
  container,
}: {
  name: string;
  pod: string;
  container: string;
}) {
  const detail = endpointDetail(pod, container);
  return (
    <TableCell className="max-w-[180px]">
      {name ? (
        <button
          type="button"
          onClick={() => dashboardStore.openServiceMapNode(name, "sql")}
          className="block max-w-full truncate text-left font-mono text-[11px] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={`${name} · ${detail || "open in service map"}`}
          data-testid="sql-endpoint-link"
        >
          {name}
        </button>
      ) : (
        <span className="font-mono text-[11px]">—</span>
      )}
      {detail ? (
        <div className="truncate text-[10px] text-muted-foreground" title={detail}>
          {detail}
        </div>
      ) : null}
    </TableCell>
  );
}

function RecentTable({ rows }: { rows: SqlRecent[] }) {
  const t = useT();
  return (
    <Table className="min-w-[760px]">
      <TableHeader className="glass-pinned-header sticky top-0 z-10">
        <TableRow>
          <TableHead className="w-[92px] text-[11px]">{t("Time bucket")}</TableHead>
          <TableHead className="text-[11px]">{t("SQL")}</TableHead>
          <TableHead className="w-[78px] text-[11px]">{t("Protocol")}</TableHead>
          <TableHead className="text-[11px]">{t("Client")}</TableHead>
          <TableHead className="text-[11px]">{t("Server")}</TableHead>
          <TableHead className="w-[72px] text-right text-[11px]">{t("Calls")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow
            key={`${row.bucket_ns}-${row.fingerprint}-${row.client}-${row.server}-${index}`}
            data-testid="sql-recent-row"
            className="text-xs"
          >
            <TableCell className="font-mono text-[10px] text-muted-foreground">
              {formatClock(row.bucket_ns)}
            </TableCell>
            <TableCell className="max-w-[520px]">
              <div
                className="truncate font-mono text-[11px]"
                title={row.sql || undefined}
              >
                {row.sql || "—"}
              </div>
            </TableCell>
            <TableCell>
              <Badge variant="outline" className="font-mono text-[10px]">
                {row.protocol || "sql"}
              </Badge>
            </TableCell>
            <EndpointCell
              name={row.client}
              pod={row.client_pod}
              container={row.client_container}
            />
            <EndpointCell
              name={row.server}
              pod={row.server_pod}
              container={row.server_container}
            />
            <TableCell className="text-right font-mono tabular-nums">
              {formatCount(row.calls)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function HotDetail({ entry, recent }: { entry: SqlHot; recent: SqlRecent[] }) {
  const t = useT();
  const points = useMemo(
    () => entry.series.map((point) => [Number(point.at_ns) / 1e6, point.calls] as [number, number]),
    [entry],
  );
  const initiators = useMemo(() => {
    const totals = new Map<string, number>();
    for (const row of recent) {
      if (row.fingerprint !== entry.fingerprint || !row.client) continue;
      totals.set(row.client, (totals.get(row.client) ?? 0) + row.calls);
    }
    return Array.from(totals, ([client, calls]) => ({ client, calls })).sort(
      (a, b) => b.calls - a.calls,
    );
  }, [entry.fingerprint, recent]);

  return (
    <section
      className="flex min-w-0 flex-col glass-surface glass-sheet border p-3"
      data-testid="sql-detail"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold">{t("SQL detail")}</h3>
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            {t("Representative statement and bucket trend")}
          </p>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {entry.protocol || "sql"}
        </Badge>
      </div>

      <pre
        className="max-h-44 overflow-auto glass-detail-inset rounded-xl border p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap"
        data-testid="sql-detail-text"
      >
        {entry.sql || "—"}
      </pre>

      <div className="metric-band mt-2 grid grid-cols-2 lg:grid-cols-3">
        <Metric label={t("Calls")} value={formatCount(entry.calls)} />
        <Metric label={t("Calls/s")} value={formatRate(entry.rate)} />
        <Metric label={t("Share")} value={formatPercent(entry.share)} />
        <Metric label={t("Clients")} value={formatCount(entry.clients)} />
        <Metric label={t("Servers")} value={formatCount(entry.servers)} />
        <Metric
          label={t("Last seen")}
          value={entry.last_ns ? formatClock(entry.last_ns) : "—"}
        />
      </div>

      <div className="mt-2">
        <div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t("Initiating clients")}
        </div>
        {initiators.length ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {initiators.map(({ client, calls }) => (
              <button
                key={client}
                type="button"
                onClick={() => dashboardStore.openServiceMapNode(client, "sql")}
                className="glass-hoverable inline-flex max-w-full items-center gap-1 rounded-full border bg-background/40 px-1.5 py-0.5 font-mono text-[10px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="sql-initiator-link"
                title={`${client} · ${formatCount(calls)} calls · open in service map`}
              >
                <span className="truncate">{client}</span>
                <span className="shrink-0 text-muted-foreground">
                  {formatCount(calls)}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="mt-1 text-[10px] text-muted-foreground">
            {t("No client attribution in this window.")}
          </p>
        )}
      </div>

      <div className="mt-3">
        <TimeChart
          series={[
            {
              name: t("Calls"),
              color: "#5b9cf6",
              area: true,
              points,
            },
          ]}
          format={formatCount}
          height={150}
          testId="sql-hot-timeseries"
          description={t("Observed calls over the selected window")}
        />
      </div>
    </section>
  );
}

export function SqlView() {
  const time = useDashboard();
  const t = useT();

  const [minutes, setMinutes] = useState<number>(15);
  const [live, setLive] = useState(true);
  const [data, setData] = useState<SqlInsightsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [nonce, setNonce] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [protocol, setProtocol] = useState("");
  const [client, setClient] = useState("");
  const [server, setServer] = useState("");
  const [normalized, setNormalized] = useState(false);
  const requestId = useRef(0);
  const pendingPick = useRef<string | null>(null);
  const pendingAt = useRef<SqlInsightsPayload | null>(null);

  // Consume navigation from a node's SQL tab once. Every filter is replaced
  // together, so a jump from node A never carries node B's old selection.
  useEffect(() => {
    const focus = time.sqlFocus;
    if (!focus) return;
    setSearch(focus.query ?? "");
    setQuery(focus.query ?? "");
    setProtocol(focus.protocol ?? "");
    setClient(focus.client ?? "");
    setServer(focus.server ?? "");
    setPicked(focus.fingerprint ?? null);
    pendingPick.current = focus.fingerprint ?? null;
    pendingAt.current = data;
    dashboardStore.consumeSqlFocus(focus.token);
  }, [time.sqlFocus]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let stopped = false;
    let active: AbortController | null = null;
    let timer: number | undefined;

    const load = async () => {
      const id = ++requestId.current;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      setRefreshing(true);
      try {
        const payload = await api.sql(
          {
            from: `now-${minutes}m`,
            until: "now",
            buckets: 60,
            limit: 15,
            q: query || undefined,
            protocol: protocol || undefined,
            client: client || undefined,
            server: server || undefined,
          },
          controller.signal,
        );
        if (stopped || id !== requestId.current) return;
        setData(payload);
        setError(null);
        setUpdatedAt(Date.now());
      } catch (err) {
        if (stopped || id !== requestId.current || isSupersededError(err)) {
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!stopped && id === requestId.current) setRefreshing(false);
      }
    };

    void load();
    if (live) {
      timer = window.setInterval(() => {
        if (document.visibilityState === "visible") void load();
      }, POLL_MS);
    }

    return () => {
      stopped = true;
      active?.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [minutes, live, time.tenant, time.refreshTick, nonce, query, protocol, client, server]);

  // Keep the detail panel useful while the top list changes: follow the same
  // digest if it is still present, otherwise fall back to the hottest one.
  useEffect(() => {
    if (!data) return;
    const wanted = pendingPick.current;
    if (wanted) {
      if (data.hot.some((entry) => entry.fingerprint === wanted)) {
        pendingPick.current = null;
        if (picked !== wanted) setPicked(wanted);
        return;
      }
      // A new payload without the target means it is not in this window's top
      // list; fall back instead of leaving the old detail selected forever.
      if (pendingAt.current && pendingAt.current !== data) {
        pendingPick.current = null;
        setPicked(data.hot[0]?.fingerprint ?? null);
      }
      return;
    }
    if (picked && data.hot.some((entry) => entry.fingerprint === picked)) return;
    setPicked(data.hot[0]?.fingerprint ?? null);
  }, [data, picked]);

  const selected = useMemo(
    () => data?.hot.find((entry) => entry.fingerprint === picked) ?? null,
    [data, picked],
  );

  const chartTimes = useMemo(
    () =>
      (data?.buckets ?? []).map((bucket) => Math.round(Number(bucket.at_ns) / 1e6)),
    [data],
  );

  const stackSeries = useMemo(() => {
    if (!data) return [];
    const stacks: SqlStackSeries[] = data.stack?.length
      ? data.stack
      : data.hot.slice(0, 8).map((entry) => ({
          fingerprint: entry.fingerprint,
          sql: entry.sql,
          protocol: entry.protocol,
          points: entry.series,
          endpoints: [],
        }));
    const series: StackedBarSeries[] = stacks.map((entry, index) => {
      let endpoints: SqlStackEndpoint[] = entry.endpoints ?? [];
      if (!endpoints.length) {
        // Older servers don't carry attribution on the stack; the recent rows
        // still name the pods and containers for this digest.
        const derived = new Map<string, SqlStackEndpoint>();
        for (const row of data.recent) {
          if (row.fingerprint !== entry.fingerprint) continue;
          const key = [
            row.client,
            row.server,
            row.client_pod,
            row.client_container,
            row.server_pod,
            row.server_container,
          ].join("\u0001");
          const known = derived.get(key);
          if (known) known.calls += row.calls;
          else {
            derived.set(key, {
              client: row.client,
              server: row.server,
              client_pod: row.client_pod,
              client_container: row.client_container,
              server_pod: row.server_pod,
              server_container: row.server_container,
              calls: row.calls,
            });
          }
        }
        endpoints = Array.from(derived.values()).sort((a, b) => b.calls - a.calls);
      }
      const describe = (service: string, pod: string, container: string) =>
        [
          service,
          `${t("pods")} ${pod || "—"}`,
          `${t("container")} ${container || "—"}`,
        ]
          .filter(Boolean)
          .join(" · ");
      const details = endpoints.slice(0, 2).map((endpoint) => {
        const parts: string[] = [];
        if (endpoint.client) {
          parts.push(
            `${t("Caller")}: ${describe(endpoint.client, endpoint.client_pod, endpoint.client_container)}`,
          );
        }
        if (endpoint.server) {
          parts.push(
            `${t("Receiver")}: ${describe(endpoint.server, endpoint.server_pod, endpoint.server_container)}`,
          );
        }
        return parts.join("  →  ");
      });
      return {
        name: `SQL ${index + 1}`,
        title: entry.sql || entry.fingerprint,
        details,
        color: SQL_COLORS[index % SQL_COLORS.length],
        points: entry.points.map(
          (point) => [Math.round(Number(point.at_ns) / 1e6), point.calls] as [number, number],
        ),
      };
    });
    if (data.stack_other?.length) {
      series.push({
        name: t("Other"),
        title: t("Other SQL statements"),
        color: OTHER_COLOR,
        points: data.stack_other.map(
          (point) => [Math.round(Number(point.at_ns) / 1e6), point.calls] as [number, number],
        ),
      });
    }
    return series;
  }, [data, t]);

  const summary = data?.summary;
  const hasSql = (summary?.calls ?? 0) > 0;
  const activeFilter = Boolean(query || protocol || client || server);
  const clearFilters = () => {
    setSearch("");
    setQuery("");
    setProtocol("");
    setClient("");
    setServer("");
  };
  const distinct = (values: string[] | undefined, current: string) =>
    Array.from(new Set([...(values ?? []), ...(current ? [current] : [])]));

  return (
    <div className="flex min-h-full flex-col gap-3 pb-4" data-testid="sql-view">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Database className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">{t("SQL insights")}</h2>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {t("Observed MySQL and PostgreSQL statements in the cluster.")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={String(minutes)} onValueChange={(value) => setMinutes(Number(value))}>
            <SelectTrigger size="sm" className="h-8 w-[150px] text-xs" aria-label={t("Range")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RANGES.map((range) => (
                <SelectItem key={range.minutes} value={String(range.minutes)}>
                  {t(range.label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <label className="glass-control flex h-8 items-center gap-2 rounded-full border px-2.5 text-xs">
            <span
              className={cn(
                "size-1.5 rounded-full",
                live ? "bg-emerald-500" : "bg-muted-foreground/40",
              )}
            />
            {live ? <GlassBadge className="bg-primary text-primary-foreground">{t("Live")}</GlassBadge> : <span>{t("Live")}</span>}
            <Switch
              checked={live}
              onCheckedChange={setLive}
              size="sm"
              aria-label={t("Live refresh")}
              data-testid="sql-live"
            />
          </label>

          <Button
            variant="outline"
            size="sm"
            className="h-8"
            onClick={() => setNonce((value) => value + 1)}
            data-testid="sql-refresh"
          >
            <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
            {t("Refresh")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
        <span>
          {live
            ? t("Live refresh every 3 seconds")
            : t("Paused — press Refresh to query again")}
        </span>
        {updatedAt ? (
          <span>
            {t("Updated")} {formatClock(updatedAt * 1e6)}
          </span>
        ) : null}
        {data ? (
          <span className="font-mono">
            {formatClock(data.from_ns)} → {formatClock(data.until_ns)}
          </span>
        ) : null}
      </div>

      <div
        className="glass-surface glass-island flex flex-wrap items-center gap-2 border p-2"
        data-testid="sql-filters"
      >
        <div className="min-w-0 flex-1 basis-56">
          <GlassInput
            value={search}
            onValueChange={(next) => {
              setSearch(next);
              if (!next) setQuery("");
            }}
            start={<Search />}
            size="sm"
            material="tinted"
            clearLabel={t("Clear search")}
            placeholder={t("Search SQL text or digest")}
            aria-label={t("Search SQL")}
            className="glass-raised glass-field-raised w-full bg-(--glass-field-fill) text-foreground"
            data-testid="sql-search"
          />
        </div>

        <Select
          value={protocol || "all"}
          onValueChange={(value) => setProtocol(value === "all" ? "" : value)}
        >
          <SelectTrigger
            size="sm"
            className="h-8 w-[140px] text-xs"
            aria-label={t("Protocol")}
            data-testid="sql-filter-protocol"
          >
            <SelectValue placeholder={t("All protocols")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All protocols")}</SelectItem>
            {distinct(data?.facets?.protocols, protocol).map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={client || "all"}
          onValueChange={(value) => setClient(value === "all" ? "" : value)}
        >
          <SelectTrigger
            size="sm"
            className="h-8 w-[170px] text-xs"
            aria-label={t("Client")}
            data-testid="sql-filter-client"
          >
            <SelectValue placeholder={t("All clients")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All clients")}</SelectItem>
            {distinct(data?.facets?.clients, client).map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={server || "all"}
          onValueChange={(value) => setServer(value === "all" ? "" : value)}
        >
          <SelectTrigger
            size="sm"
            className="h-8 w-[170px] text-xs"
            aria-label={t("Server")}
            data-testid="sql-filter-server"
          >
            <SelectValue placeholder={t("All servers")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All servers")}</SelectItem>
            {distinct(data?.facets?.servers, server).map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {activeFilter ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            onClick={clearFilters}
            data-testid="sql-clear-filters"
          >
            <X className="size-3" />
            {t("Clear filters")}
          </Button>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          data-testid="sql-error"
        >
          <span className="min-w-0 break-words">{error}</span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => setNonce((value) => value + 1)}
          >
            {t("Retry")}
          </Button>
        </div>
      ) : null}

      {!data && refreshing ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {t("Loading SQL insights…")}
        </div>
      ) : null}

      {data ? (
        <>
          <div className="metric-band grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5">
            <Metric
              label={t("Observed calls")}
              value={formatCount(summary?.calls ?? 0)}
              hint={t("From kernel-observed statements")}
            />
            <Metric
              label={t("Calls/s")}
              value={formatRate(summary?.calls_per_sec ?? 0)}
              hint={t("Observed calls per second")}
            />
            <Metric
              label={t("SQL statements")}
              value={formatCount(summary?.statements ?? 0)}
              hint={t("Distinct statement digests")}
            />
            <Metric
              label={t("Clients")}
              value={formatCount(summary?.clients ?? 0)}
              hint={t("Distinct clients issuing SQL")}
            />
            <Metric
              label={t("Servers")}
              value={formatCount(summary?.servers ?? 0)}
              hint={t("Distinct servers receiving SQL")}
            />
          </div>

          {!hasSql ? (
            <div
              className="flex min-h-[280px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center"
              data-testid={activeFilter ? "sql-no-match" : "sql-empty"}
            >
              {activeFilter ? (
                <>
                  <Search className="size-5 text-muted-foreground" />
                  <div className="text-sm font-medium">{t("No SQL matches these filters.")}</div>
                  <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                    {t("Try a different search term or clear the filters.")}
                  </p>
                  <Button variant="outline" size="sm" onClick={clearFilters}>
                    {t("Clear filters")}
                  </Button>
                </>
              ) : (
                <>
                  <Activity className="size-5 text-muted-foreground" />
                  <div className="text-sm font-medium">{t("No SQL observed in this window.")}</div>
                  <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                    {t(
                      "Make sure the agent is running on a node with MySQL or PostgreSQL traffic, then widen the window or wait for the next bucket.",
                    )}
                  </p>
                </>
              )}
            </div>
          ) : (
            <>
              <section className="glass-data rounded-xl border p-3" data-testid="sql-activity">
                <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">{t("SQL activity")}</h3>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">
                      {t("Observed calls per bucket across the window")}
                    </p>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">
                      {t("Hover a coloured segment to see the SQL statement.")}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <GlassButtonGroup
                      size="sm"
                      material="tinted"
                      className="glass-raised bg-(--glass-control-fill) text-foreground"
                      aria-label={t("Chart mode")}
                    >
                      <GlassButtonGroupItem
                        className={cn(
                          "px-2.5 text-xs transition-colors",
                          !normalized
                            ? "bg-primary/15 font-medium text-primary"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        aria-pressed={!normalized}
                        onClick={() => setNormalized(false)}
                        data-testid="sql-chart-counts"
                      >
                        {t("Counts")}
                      </GlassButtonGroupItem>
                      <GlassButtonGroupItem
                        className={cn(
                          "px-2.5 text-xs transition-colors",
                          normalized
                            ? "bg-primary/15 font-medium text-primary"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        aria-pressed={normalized}
                        onClick={() => setNormalized(true)}
                        data-testid="sql-chart-normalized"
                      >
                        {t("100%")}
                      </GlassButtonGroupItem>
                    </GlassButtonGroup>
                    <Badge variant="outline" className="text-[10px]">
                      {formatCount(summary?.calls ?? 0)} {t("calls")}
                    </Badge>
                  </div>
                </div>
                <StackedBarChart
                  times={chartTimes}
                  series={stackSeries}
                  format={formatCount}
                  normalized={normalized}
                  height={210}
                  testId="sql-activity-chart"
                  description={t(
                    "Observed calls stacked by SQL digest over the selected window",
                  )}
                />
              </section>

              <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1.45fr)_minmax(340px,1fr)]">
                <section
                  className="min-w-0 glass-data rounded-xl border"
                  data-testid="sql-hot"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2 border-b px-3 py-2">
                    <div>
                      <h3 className="text-xs font-semibold">{t("Top SQL")}</h3>
                      <p className="mt-0.5 text-[10px] text-muted-foreground">
                        {t("Ranked by observed calls in the window")}
                      </p>
                    </div>
                    <span className="text-[10px] text-muted-foreground">
                      {formatCount(data.hot.length)} {t("digests")}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <Table className="min-w-[680px]">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-7 text-[11px]">#</TableHead>
                          <TableHead className="text-[11px]">{t("SQL")}</TableHead>
                          <TableHead className="w-[74px] text-[11px]">{t("Protocol")}</TableHead>
                          <TableHead className="w-[68px] text-right text-[11px]">
                            {t("Calls")}
                          </TableHead>
                          <TableHead className="w-[68px] text-right text-[11px]">
                            {t("Calls/s")}
                          </TableHead>
                          <TableHead className="w-[112px] text-[11px]">{t("Share")}</TableHead>
                          <TableHead className="w-[52px] text-right text-[11px]">
                            {t("Clients")}
                          </TableHead>
                          <TableHead className="w-[52px] text-right text-[11px]">
                            {t("Servers")}
                          </TableHead>
                          <TableHead className="w-[80px] text-[11px]">
                            {t("Last seen")}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.hot.map((entry, index) => {
                          const active = selected?.fingerprint === entry.fingerprint;
                          return (
                            <TableRow
                              key={entry.fingerprint}
                              data-testid="sql-hot-row"
                              data-state={active ? "selected" : undefined}
                              className="cursor-pointer text-xs"
                              onClick={() => setPicked(entry.fingerprint)}
                            >
                              <TableCell className="font-mono text-[10px] text-muted-foreground">
                                {index + 1}
                              </TableCell>
                              <TableCell className="max-w-[300px]">
                                <button
                                  type="button"
                                  className="block w-full truncate text-left font-mono text-[11px] hover:underline"
                                  title={entry.sql || undefined}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setPicked(entry.fingerprint);
                                  }}
                                >
                                  {entry.sql || "—"}
                                </button>
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {entry.protocol || "sql"}
                                </Badge>
                              </TableCell>
                              <TableCell className="text-right font-mono tabular-nums">
                                {formatCount(entry.calls)}
                              </TableCell>
                              <TableCell className="text-right font-mono tabular-nums text-muted-foreground">
                                {formatRate(entry.rate)}
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-1.5">
                                  <span className="w-9 text-right font-mono text-[10px] tabular-nums">
                                    {formatPercent(entry.share)}
                                  </span>
                                  <span className="h-1 w-12 overflow-hidden rounded-full bg-muted">
                                    <span
                                      className="block h-full rounded-full bg-primary"
                                      style={{
                                        width: `${Math.min(100, Math.max(0, entry.share * 100))}%`,
                                      }}
                                    />
                                  </span>
                                </div>
                              </TableCell>
                              <TableCell className="text-right font-mono tabular-nums">
                                {formatCount(entry.clients)}
                              </TableCell>
                              <TableCell className="text-right font-mono tabular-nums">
                                {formatCount(entry.servers)}
                              </TableCell>
                              <TableCell className="font-mono text-[10px] text-muted-foreground">
                                {entry.last_ns ? formatClock(entry.last_ns) : "—"}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </section>

                {selected ? (
                  <HotDetail entry={selected} recent={data.recent} />
                ) : (
                  <section className="flex min-h-[220px] items-center justify-center rounded-lg border border-dashed p-4 text-center text-[11px] text-muted-foreground">
                    {t("Select a SQL statement to inspect its activity.")}
                  </section>
                )}
              </div>

              <section
                className="min-w-0 glass-data rounded-xl border"
                data-testid="sql-recent"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b px-3 py-2">
                  <div>
                    <h3 className="text-xs font-semibold">{t("Recent statements")}</h3>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">
                      {t("Latest observations as they cross the cluster")}
                    </p>
                  </div>
                  <span className="text-[10px] text-muted-foreground">
                    {formatCount(data.recent.length)} {t("rows")}
                  </span>
                </div>
                {data.recent.length ? (
                  <div className="max-h-[420px] overflow-auto [&_[data-slot=table-container]]:overflow-visible">
                    <RecentTable rows={data.recent} />
                  </div>
                ) : (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                    {t("No recent statements in this window.")}
                  </div>
                )}
              </section>
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
