"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Coffee, Cpu, Boxes, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassButtonGroup, GlassButtonGroupItem } from "@/components/liquid-glass/glass-button-group";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api";
import { formatBytes, formatRelative } from "@/lib/format";
import { iso } from "@/lib/time";
import type {
  CapabilityPayload,
  DirectivesPayload,
  MemoryCoveragePayload,
  MemoryCoverageRow,
  MemoryPoint,
  MemoryProcessRow,
  ServiceMapNode,
} from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";

/** The coverage table has sixteen columns; detail and empty rows span all of them. */
const COLUMN_COUNT = 16;

const workloadBase = (name: string) => name.slice(name.lastIndexOf("/") + 1);

/**
 * Do two workload names refer to the same workload?
 *
 * Namespaced names only ever match exactly: `ns-a/api` and `ns-b/api` are
 * different workloads with the same base name. A bare name (no namespace) may
 * refer to a namespaced one, but only when exactly one namespaced name in the
 * pool carries that base name — with two `api` workloads in different
 * namespaces a bare `api` is ambiguous and must match neither.
 */
export function sameWorkload(
  a: string,
  b: string,
  pool: readonly string[] = [a, b],
): boolean {
  if (a === b) return true;
  const aNamespaced = a.includes("/");
  const bNamespaced = b.includes("/");
  if (aNamespaced === bNamespaced) return false;
  const bare = aNamespaced ? b : a;
  const full = aNamespaced ? a : b;
  if (workloadBase(full) !== bare) return false;
  const namespaced = new Set(pool.filter((name) => name.includes("/")));
  namespaced.add(full);
  let matches = 0;
  for (const name of namespaced) {
    if (workloadBase(name) === bare) matches += 1;
  }
  return matches === 1;
}

/**
 * What the native allocation numbers rest on.
 *
 * A page that shows "12 GB allocated" and nothing else is asking to be trusted.
 * This one shows the bytes next to the evidence: how many batches arrived, what
 * interval the reader sampled at, which reader produced it, whether the workload
 * is still switched on, and when the last sample landed. `coverage` — how many
 * processes were seen, injected, or skipped and why — lives in the agent today
 * and is shown as "not reported yet" rather than guessed.
 */
export function MemoryView() {
  // The window comes from the toolbar, not from `dataRange`: the latter is the
  // extent of everything stored, so using it made "Last hour" silently mean
  // "since the beginning" and the cumulative readers reported a lifetime total
  // under a one-hour label.
  const time = useDashboard();
  const t = useT();
  // Brush/zoom changes only fromNs/untilNs, so both belong in the window
  // dependencies or the table would keep showing the previous slice.
  const window = useMemo(
    () => dashboardStore.resolveWindow(),
    [
      time.range,
      time.mode,
      time.domainFrom,
      time.domainUntil,
      time.fromNs,
      time.untilNs,
    ],
  );
  // Global reloads (Refresh/R) bump the store's refresh tick; the view has to
  // follow it when the shared dashboard controls refresh.
  const refreshTick = time.refreshTick;
  const [data, setData] = useState<MemoryCoveragePayload | null>(null);
  // Reader states come from the agent, not from the switchboard: a workload
  // can be switched on and still have no reader attached, and the page has to
  // say which of those it is looking at.
  const [capabilities, setCapabilities] = useState<CapabilityPayload | null>(null);
  // The Go heap switch is the same directive the service map edits: agents poll
  // one list, so flipping it here is what makes the Go runtime start reporting.
  const [directives, setDirectives] = useState<string[]>([]);
  // The map knows which workloads the profiler has already reached, so a Go
  // service that has not produced a heap yet can still be listed — otherwise
  // the only way to find it was to remember its name and open it from the map.
  const [mapNodes, setMapNodes] = useState<ServiceMapNode[]>([]);
  const [toggling, setToggling] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  // The trend is behind a click: most of the time the latest numbers are all
  // that is needed, and a chart per row would turn a scan into a read.
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  const capabilityFor = useCallback(
    (workload: string) => {
      // The Go heap reader is the only one left; the `native_alloc` reader this
      // used to look up was removed, so every row read "unknown" even while its
      // profiles were arriving.
      //
      // The names do not always agree: coverage rows carry the service name a
      // profile was reported under, while a capability row carries the name the
      // switch uses (`namespace/workload`). Comparing only the full strings
      // leaves a working reader looking unknown, so the workload name is
      // compared as well.
      const capabilityWorkloads =
        capabilities?.capabilities.map((entry) => entry.workload) ?? [];
      const pool = [...capabilityWorkloads, workload];
      const row = capabilities?.capabilities.find(
        (entry) =>
          entry.reader === "go_heap" &&
          sameWorkload(entry.workload, workload, pool),
      );
      if (!row?.state) return "unknown";
      // Pods first, then processes: a reader that reached two of three pods is
      // a different problem from one that reached every pod but half of the
      // processes inside them.
      const pods = `${row.pods_active ?? 0}/${row.pods_reported ?? 0} Pods`;
      const procs = `${row.attached ?? 0}/${row.detected ?? 0} Processes`;
      // A reason is only worth showing when it is not simply "no samples yet":
      // that one is the normal state of a freshly switched-on workload.
      const reason =
        row.reason && row.state !== "active" ? ` · ${row.reason}` : "";
      return `${row.state} · ${pods} · ${procs}${reason}`;
    },
    [capabilities],
  );
  const from = window.from;
  const until = window.until;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const params = from && until ? { from: iso(from), until: iso(until) } : {};
    api
      .capabilities(controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) setCapabilities(payload);
      })
      .catch(() => undefined);
    api
      .profilingDirectives(controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) setDirectives(payload.workloads ?? payload.directives?.map((entry) => entry.workload) ?? []);
      })
      .catch(() => undefined);
    api
      .serviceMap(params, controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) setMapNodes(payload.nodes ?? []);
      })
      .catch(() => undefined);
    api
      .memoryCoverage(params, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        setData(payload);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [from, until, nonce, refreshTick]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);
  const goHeapOn = (workload: string) => {
    const pool = [...directives, workload];
    return directives.some((name) => sameWorkload(name, workload, pool));
  };
  // A switched-on workload that has not reported yet still deserves a row: the
  // switch is exactly what the user opened this page to find, and hiding it
  // until the first profile lands makes an unread heap look like an empty one.
  const rows = useMemo(() => {
    const base = data?.workloads ?? [];
    const allWorkloads = [
      ...base.map((row) => row.workload),
      ...directives,
      ...mapNodes
        .filter((node) => node.runtime === "go" && node.kind === "workload")
        .map((node) => node.id),
    ];
    const known = (name: string) =>
      base.some((row) => sameWorkload(row.workload, name, allWorkloads));
    const missing = directives
      .filter((name) => !known(name))
      .map<MemoryCoverageRow>((name) => ({
        workload: name,
        enabled: true,
        requested_alloc_bytes: 0,
        inuse_bytes: 0,
        runtime: null,
        batches: 0,
        sampling_interval: null,
        sampling_label: null,
        reader: "go_heap",
        first_seen_ns: 0,
        last_seen_ns: 0,
        coverage: null,
      }));
    // Go services the profiler has already reached but that have not sent a
    // heap yet: the runtime is on the map node, so the page can offer the
    // switch instead of making the operator go find the workload elsewhere.
    const goMissing = mapNodes
      .filter((node) => node.runtime === "go" && node.kind === "workload")
      .filter(
        (node) =>
          !known(node.id) &&
          !directives.some((name) => sameWorkload(name, node.id, allWorkloads)),
      )
      .map<MemoryCoverageRow>((node) => ({
        workload: node.id,
        enabled: false,
        requested_alloc_bytes: 0,
        inuse_bytes: 0,
        runtime: "go",
        batches: 0,
        sampling_interval: null,
        sampling_label: null,
        reader: "go_heap",
        first_seen_ns: 0,
        last_seen_ns: 0,
        coverage: null,
      }));
    return [...base, ...missing, ...goMissing];
  }, [data, directives, mapNodes]);

  // The list is a directory, not a feeding chart: with a hundred workloads the
  // interesting row is found by typing part of its name. Pagination keeps the
  // table to a height an operator can scan without scrolling past headers.
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((row) => row.workload.toLowerCase().includes(needle));
  }, [rows, query]);
  const pageSize = 25;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pageCount - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);
  useEffect(() => {
    setPage(0);
  }, [query]);

  const toggleGoHeap = useCallback(
    async (row: MemoryCoverageRow, enabled: boolean) => {
      setToggling(row.workload);
      setToggleError(null);
      // Flip locally first: the agent polls the same list, and waiting for the
      // round trip would make the switch feel broken for a second.
      setDirectives((current) => {
        const pool = [...current, row.workload];
        return enabled
          ? [...current.filter((name) => !sameWorkload(name, row.workload, pool)), row.workload]
          : current.filter((name) => !sameWorkload(name, row.workload, pool));
      });
      try {
        const payload: DirectivesPayload = await api.setProfilingDirective(
          row.workload,
          enabled,
          "go_heap",
        );
        setDirectives(
          payload.workloads ??
            payload.directives?.map((entry) => entry.workload) ??
            (enabled ? [row.workload] : []),
        );
        refresh();
      } catch (cause: unknown) {
        setDirectives((current) => {
          const pool = [...current, row.workload];
          return enabled
            ? current.filter((name) => !sameWorkload(name, row.workload, pool))
            : [...current, row.workload];
        });
        setToggleError(
          `${row.workload}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        setToggling(null);
      }
    },
    [refresh],
  );

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium">{t("Heap profiles")}</h2>
          <p className="text-[11px] text-muted-foreground">
            {t(
              "Bytes, batches and sampling interval for every workload a heap reader reports on. Go heaps come from the runtime, userspace native allocations from the allocator reader. Bytes are an estimate from the reader's sampling interval, so compare workloads and stacks rather than treating them as exact counters.",
            )}
          </p>
        </div>
      </div>

      {error || toggleError ? (
        <p className="text-xs text-destructive" data-testid="memory-error">
          {error ?? toggleError}
        </p>
      ) : null}

      {/*
        Three layers, one page: L1 (what the reader says was allocated) is the
        table; L0 (what the processes actually hold) is behind a click. The
        allocator-native L2 layer was removed with the userspace reader, so the
        page no longer advertises a layer that cannot fill.
      */}
      <p className="text-[11px] text-muted-foreground" data-testid="memory-summary">
        {rows.length} {t(rows.length === 1 ? "workload" : "workloads")} ·{" "}
        {capabilities?.capabilities.reduce((sum, entry) => sum + (entry.pods_reported ?? 0), 0) ?? 0}{" "}
        {t("pods")} ·{" "}
        {capabilities?.capabilities.reduce((sum, entry) => sum + (entry.attached ?? 0), 0) ?? 0}{" "}
        {t("processes")} ·{" "}
        {capabilities?.capabilities.filter((entry) => entry.state === "active").length ?? 0}{" "}
        {t("readers active")}
        {/* The window the totals cover. Cumulative readers keep one running
            total per series, so a wider window genuinely reports more bytes;
            without this line an inflated row looks like a double count. */}
        {data?.from_ns && data?.until_ns
          ? ` · ${t("window")} ${formatRelative(data.from_ns)} → ${formatRelative(data.until_ns)}`
          : ""}
      </p>

      <div className="glass-surface glass-feature-toolbar flex flex-wrap items-center justify-between gap-2 border px-3 py-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t("Profiles (L1)")}</h3>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <GlassInput
            size="sm"
            start={<Search />}
            material="tinted"
            value={query}
            onValueChange={setQuery}
            placeholder={t("Filter workloads…")}
            aria-label={t("Filter workloads")}
            data-testid="memory-search"
            className="glass-raised glass-field-raised w-52 max-w-full bg-(--glass-field-fill) text-foreground"
          />
          <span className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
            {filtered.length === 0
              ? "0"
              : `${current * pageSize + 1}–${Math.min(
                  filtered.length,
                  (current + 1) * pageSize,
                )}`}{" "}
            / {filtered.length}
          </span>
          <GlassButtonGroup size="sm" material="tinted" className="glass-raised bg-(--glass-control-fill) text-foreground" aria-label={t("Pagination")}>
            <GlassButtonGroupItem
              onClick={() => setPage(Math.max(0, current - 1))}
              disabled={current === 0}
              aria-label={t("Previous page")}
              data-testid="memory-pager-prev"
            >
              {t("Prev")}
            </GlassButtonGroupItem>
            <GlassButtonGroupItem
              onClick={() => setPage(Math.min(pageCount - 1, current + 1))}
              disabled={current >= pageCount - 1}
              aria-label={t("Next page")}
              data-testid="memory-pager-next"
            >
              {t("Next")}
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("Workload")}</TableHead>
            <TableHead>{t("Language")}</TableHead>
            <TableHead>{t("Go heap")}</TableHead>
            <TableHead className="text-right">{t("Requested")}</TableHead>
            <TableHead className="text-right">{t("In use")}</TableHead>
            <TableHead className="text-right">{t("Batches")}</TableHead>
            <TableHead>{t("Sampling")}</TableHead>
            <TableHead>{t("Reader")}</TableHead>
            <TableHead>{t("Semantics")}</TableHead>
            <TableHead>{t("Capability")}</TableHead>
            <TableHead>{t("Coverage")}</TableHead>
            <TableHead className="text-right">RSS</TableHead>
            <TableHead className="text-right">PSS</TableHead>
            <TableHead className="text-right">{t("Pod cgroup")}</TableHead>
            <TableHead>{t("State")}</TableHead>
            <TableHead className="text-right">{t("Last sample")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {visible.map((row) => (
            <Fragment key={row.workload}>
              <TableRow
                data-testid="memory-row"
                className={row.history?.length ? "cursor-pointer" : undefined}
                onClick={() =>
                  setOpen(open === row.workload ? null : row.workload)
                }
              >
                <TableCell className="font-mono text-xs">{row.workload}</TableCell>
              <TableCell>
                <RuntimeBadge runtime={row.runtime} />
              </TableCell>
              <TableCell onClick={(event) => event.stopPropagation()}>
                {/* The switch flips the Go heap reader for this workload. The
                    JVM dump and the userspace allocator were removed, so a JVM
                    row has no reader left to turn on; the tooltip says why
                    instead of drawing a switch that cannot deliver. */}
                <span
                  className="inline-flex items-center gap-2"
                  title={
                    row.runtime === "jvm"
                      ? t("The JVM heap dump was removed; only Go heaps are read.")
                      : t("Read this workload's Go heap from the runtime. Go workloads only.")
                  }
                >
                  <Switch
                    checked={goHeapOn(row.workload)}
                    disabled={row.runtime === "jvm" || toggling === row.workload}
                    onCheckedChange={(checked) => toggleGoHeap(row, checked)}
                    aria-label={`${t("Go heap")}: ${row.workload}`}
                    data-testid="memory-goheap-toggle"
                  />
                  {toggling === row.workload ? (
                    <span className="text-[10px] text-muted-foreground">{t("saving")}</span>
                  ) : null}
                </span>
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {formatBytes(row.requested_alloc_bytes)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.inuse_bytes ? formatBytes(row.inuse_bytes) : "–"}
              </TableCell>
              <TableCell className="text-right tabular-nums">{row.batches}</TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {row.sampling_label ?? t("unknown")}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {row.reader ?? t("runtime")}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {row.reader === "bpftime-userspace"
                  ? t("delta (this window)")
                  : t("cumulative (since start)")}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {capabilityFor(row.workload)}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {row.coverage
                  ? `${row.coverage.attached}/${row.coverage.detected} ${t("processes")}${
                      Object.entries(row.coverage.skipped ?? {})
                        .map(([reason, count]) => `, ${count} ${reason}`)
                        .join("") || ""
                    }`
                  : t("not reported")}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.coverage?.process_rss_bytes
                  ? formatBytes(row.coverage.process_rss_bytes)
                  : "–"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.coverage?.process_pss_bytes
                  ? formatBytes(row.coverage.process_pss_bytes)
                  : "–"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.coverage?.memory_bytes ? formatBytes(row.coverage.memory_bytes) : "–"}
              </TableCell>
              <TableCell className="text-xs">
                {/* The switch is on the workload, not on the profile's service
                    name, so a row can be full of samples and still be
                    "switched off": the two columns describe different things and
                    must not contradict each other. Samples in the window win. */}
                {row.enabled || row.batches > 0 ? t("reader on") : t("reader off")}
              </TableCell>
              <TableCell
                className="text-right text-xs text-muted-foreground"
                title={row.last_seen_ns > 0 ? undefined : t("Not sampled yet")}
              >
                {row.last_seen_ns > 0 ? formatRelative(row.last_seen_ns) : "—"}
              </TableCell>
              </TableRow>
              {open === row.workload ? (
                <TableRow data-testid="memory-detail">
                  <TableCell colSpan={COLUMN_COUNT} className="whitespace-normal">
                    <section className="glass-surface glass-sheet min-w-0 space-y-2 border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold">{t("Process memory (L0)")}</h4>
                        <Button variant="outline" size="sm" onClick={() => {
                          const canonical = mapNodes.find((node) =>
                            sameWorkload(node.id, row.workload, mapNodes.map(({ id }) => id)),
                          )?.id ?? row.workload;
                          const [namespace, workload] = canonical.split("/");
                          dashboardStore.showProfile(workload ? [
                            { label: "k8s_namespace", op: "=", value: namespace },
                            { label: "k8s_workload", op: "=", value: workload },
                          ] : [{ label: "service_name", op: "=", value: row.workload }], "inuse_space");
                        }}>{t("Open memory flamegraph")}</Button>
                      </div>
                      {row.history?.length ? <MemoryTrend points={row.history} /> : null}
                      <ProcessTable workload={mapNodes.find(({ id }) =>
                        sameWorkload(id, row.workload, mapNodes.map(({ id }) => id)),
                      )?.id ?? row.workload} refreshTick={refreshTick} />
                    </section>
                  </TableCell>
                </TableRow>
              ) : null}
            </Fragment>
          ))}
          {!visible.length && !loading ? (
            <TableRow>
              <TableCell colSpan={COLUMN_COUNT} className="text-xs text-muted-foreground">
                {query.trim()
                  ? `${t("No workload matches")} “${query.trim()}”.`
                  : t(
                      "No workload reports memory in this window. Switch the Go heap on for a Go workload with the switch above, or from the service map, and its heap will show up here.",
                    )}
              </TableCell>
            </TableRow>
          ) : null}
        </TableBody>
      </Table>

      {data?.workloads.length ? (
        <p className="text-[11px] text-muted-foreground" data-testid="memory-coverage-note">
          {t(
            "Coverage is reported by the reader inside the target pod: the dynamic processes it found, how many it is attached to, and why it left the rest alone. A workload that is switched on but attached to nothing shows up here instead of hiding behind a plausible number.",
          )}
        </p>
      ) : null}
    </div>
  );
}
/**
 * The language the profiler reached inside a workload.
 *
 * A dash is deliberate: the kernel profiler samples every language equally, so
 * a workload that only ever reported CPU frames has no language to show. Making
 * that look like "unknown" would suggest the reader failed, which is not what
 * happened.
 */
function RuntimeBadge({ runtime }: { runtime: MemoryCoverageRow["runtime"] }) {
  const t = useT();
  if (!runtime) {
    return <span className="text-xs text-muted-foreground">–</span>;
  }
  const Icon = runtime === "jvm" ? Coffee : runtime === "go" ? Boxes : Cpu;
  const label = runtime === "jvm" ? "JVM" : runtime === "go" ? "Go" : t("native");
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <Icon aria-hidden className="size-3.5" />
      {label}
    </span>
  );
}
/**
 * The three memory numbers over time.
 *
 * One axis for all three: RSS, PSS and the pod's cgroup total are the same
 * quantity measured at different scopes, so separate axes would invite a
 * comparison that does not hold. The scale is the peak of the window, not the
 * last point — a line that just doubled must not look flat.
 */
function MemoryTrend({ points }: { points: MemoryPoint[] }) {
  const t = useT();
  if (points.length < 2) {
    return <p className="text-xs text-muted-foreground">{t("Not enough samples yet.")}</p>;
  }
  const peak = Math.max(
    ...points.map((point) => Math.max(point.rss_bytes, point.pss_bytes, point.cgroup_bytes)),
    1,
  );
  // Position by wall-clock time, not by array index: samples arrive at an
  // uneven cadence, and spacing them evenly misrepresents the trend.
  const minAt = Math.min(...points.map((point) => point.at_ns));
  const maxAt = Math.max(...points.map((point) => point.at_ns));
  const span = maxAt - minAt;
  const line = (pick: (point: MemoryPoint) => number) =>
    points
      .map((point, index) => {
        const x =
          span > 0
            ? ((point.at_ns - minAt) / span) * 100
            : (index / (points.length - 1)) * 100;
        const y = 100 - (pick(point) / peak) * 100;
        return `${x.toFixed(2)},${y.toFixed(2)}`;
      })
      .join(" ");
  const last = points[points.length - 1];
  return (
    <div className="mt-2 space-y-1">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-20 w-full">
        <polyline points={line((point) => point.cgroup_bytes)} fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="0.6" />
        <polyline points={line((point) => point.rss_bytes)} fill="none" stroke="currentColor" strokeWidth="1" />
        <polyline points={line((point) => point.pss_bytes)} fill="none" stroke="currentColor" strokeOpacity="0.6" strokeDasharray="2 1" strokeWidth="0.8" />
      </svg>
      <p className="text-[11px] text-muted-foreground">
        RSS {formatBytes(last.rss_bytes)} · PSS {formatBytes(last.pss_bytes)} · cgroup{" "}
        {formatBytes(last.cgroup_bytes)} · {points.length} {t("points")} · {t("peak")}{" "}
        {formatBytes(peak)} · {t("solid RSS, dashed PSS, faint cgroup")}
      </p>
    </div>
  );
}

/**
 * The processes behind a pod's memory number.
 *
 * The cgroup total says how much the pod uses; only `/proc` can say which
 * process is growing. Rows without PSS carry the reason instead of a zero.
 */
function ProcessTable({
  workload,
  refreshTick,
}: {
  workload: string;
  refreshTick: number;
}) {
  const t = useT();
  const [rows, setRows] = useState<MemoryProcessRow[] | null>(null);
  const [omitted, setOmitted] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // A new request starts from the loading state: leaving the old rows or a
    // previous error on screen would make a retry look like it did nothing.
    setRows(null);
    setOmitted(0);
    setError(null);
    api
      .memoryProcesses({ workload, limit: "10" }, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        setRows(payload.processes ?? []);
        setError(null);
        setOmitted(payload.omitted ?? 0);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // The old code only set the note, which is rendered in the non-empty
        // branch; the table stayed on "Loading processes…" forever.
        setRows([]);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [workload, refreshTick]);

  if (error) {
    return (
      <p className="mt-3 text-xs text-destructive" data-testid="memory-process-error">
        {t("Could not load per-process memory")}: {error}
      </p>
    );
  }
  if (rows === null) {
    return <p className="mt-3 text-xs text-muted-foreground">{t("Loading processes…")}</p>;
  }
  if (!rows.length) {
    return (
      <p className="mt-3 text-xs text-muted-foreground">
        {t("This workload's pods have not reported per-process memory yet.")}
      </p>
    );
  }
  return (
    <div className="mt-3 space-y-1" data-testid="memory-processes">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>PID</TableHead>
            <TableHead>{t("Process")}</TableHead>
            <TableHead className="text-right">RSS</TableHead>
            <TableHead className="text-right">PSS</TableHead>
            <TableHead className="text-right">{t("Private dirty")}</TableHead>
            <TableHead className="text-right">{t("Swap")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((process) => (
            <TableRow key={`${process.pod ?? ""}-${process.pid}-${process.start_ns ?? 0}`}>
              <TableCell className="text-xs tabular-nums">{process.pid}</TableCell>
              <TableCell className="text-xs">
                {process.comm}
                <span className="ml-2 text-muted-foreground">{[process.pod, process.executable].filter(Boolean).join(" · ")}</span>
              </TableCell>
              <TableCell className="text-right text-xs tabular-nums">
                {formatBytes(process.rss_bytes ?? 0)}
              </TableCell>
              <TableCell className="text-right text-xs tabular-nums">
                {process.pss_bytes == null ? (process.missing ?? "—") : formatBytes(process.pss_bytes)}
              </TableCell>
              <TableCell className="text-right text-xs tabular-nums">
                {process.private_dirty_bytes == null
                  ? (process.missing ?? "—")
                  : formatBytes(process.private_dirty_bytes)}
              </TableCell>
              <TableCell className="text-right text-xs tabular-nums">
                {process.swap_bytes == null ? "—" : formatBytes(process.swap_bytes)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          {omitted} {t("smaller processes not listed")}
        </p>
      ) : null}
    </div>
  );
}