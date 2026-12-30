"use client";

// The service map.
//
// A layered graph read left to right: entry points on the left, what they call
// to their right. Nodes are DOM cards (`Card`), edges are one SVG, and both sit
// in a single transformed layer so pan and zoom are a CSS transform rather than
// a re-layout.
//
// The map answers "who talks to whom, how much, and how fast" — every edge is
// labelled with its rate and its round-trip time — and a click opens the panel
// that answers "and how is it doing", one hop of neighbours plus seven tabs of
// measurements.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/empty-state";
import { QueryProgress } from "@/components/ui/query-progress";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { formatCount, formatDuration } from "@/lib/format";
import { useT } from "@/lib/i18n";
import {
  EDGE_DASH,
  EDGE_STYLE,
  KIND,
  expandCronJobPods,
  groupCronJobs,
  nodeLabel,
  searchNodes,
  visibleEdges,
  visibleMap,
} from "@/lib/servicemap-graph";
import { useSettings } from "@/lib/settings";
import { dashboardStore } from "@/lib/store";
import type { ServiceMapNode } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

import { ServiceGraph } from "./service-map/graph-canvas";
import { NodePanel } from "./service-map/node-panel";

function LegendSwatch({ kind }: { kind: keyof typeof KIND }) {
  return (
    <span className="relative inline-flex h-2.5 w-4 overflow-hidden rounded-[3px] border border-white/10">
      <span className="h-full w-[2px]" style={{ background: KIND[kind].bar }} />
      <span className="h-full flex-1" style={{ background: KIND[kind].tint }} />
    </span>
  );
}

/**
 * One line of the edge key: the stroke the map would draw, and the label.
 *
 * A sample is not decoration here — `strokeDasharray` and the colour are read
 * from the same constants the canvas uses, so tuning the map cannot leave the
 * legend telling a different story.
 */
function EdgeSample({
  tone,
  label,
}: {
  tone: "idle" | "emphasis" | "warn" | "external";
  label: string;
}) {
  const color = EDGE_STYLE[tone];
  const dashed = tone === "warn" || tone === "external";
  return (
    <span className="flex items-center gap-1">
      <svg viewBox="0 0 26 8" className="h-2 w-[26px] shrink-0" aria-hidden="true">
        <line
          x1="0"
          y1="4"
          x2="18.5"
          y2="4"
          stroke={color}
          strokeWidth={tone === "emphasis" ? 2.2 : 1.6}
          strokeLinecap="butt"
          strokeDasharray={dashed ? EDGE_DASH[tone as "warn" | "external"] : undefined}
        />
        {/* The same dart the canvas draws: notched back, so the key shows the
            shape the map actually strokes rather than a generic triangle. */}
        <path d="M25,4 L18,6.9 L20.4,4 L18,1.1 Z" fill={color} />
      </svg>
      {label}
    </span>
  );
}

function StatusGlyphLegend({ tone }: { tone: "ok" | "warn" | "muted" }) {
  const color = tone === "ok" ? "#4fbf8b" : tone === "warn" ? "#f2a65a" : "#6b7585";
  return (
    <svg viewBox="0 0 12 12" className="size-2.5" aria-hidden="true">
      {tone === "ok" ? <circle cx="6" cy="6" r="4" fill={color} /> : null}
      {tone === "warn" ? <path d="M6 1.3 11.2 10.5H0.8z" fill={color} /> : null}
      {tone === "muted" ? (
        <circle cx="6" cy="6" r="3.5" fill="none" stroke={color} strokeWidth="1.4" />
      ) : null}
    </svg>
  );
}

export function ServiceMapView() {
  const state = useDashboard();
  const t = useT();
  const settings = useSettings();
  const map = state.serviceMap;
  // The store owns the open node so the SQL view can hand one over when it
  // jumps here. The selection used to be local; cross-view links need a target.
  const selected = state.mapNode || null;
  const centeredNonce = useRef(0);
  // Focus belongs to the view, not to the canvas: the control that turns it on
  // lives in the node panel, which is open exactly when a node is selected.
  const [focus, setFocus] = useState(false);

  // ---- search ------------------------------------------------------------
  //
  // The box sits in the map's own row rather than floating over the canvas:
  // an overlay covers the first column of cards, which is exactly where the
  // entry points are.
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const searchInput = useRef<HTMLInputElement | null>(null);
  const [center, setCenter] = useState<{ id: string; nonce: number } | null>(null);

  // CronJob runs are folded into their CronJob unless the reader opted out.
  // The split happens before anything else looks at the map, so search, the
  // legend and the node panel all agree on which cards exist.
  const [expandedCronJobs, setExpandedCronJobs] = useState<ReadonlySet<string>>(() => new Set());
  const original = useMemo(
    () => expandCronJobPods(map?.nodes ?? [], map?.edges ?? [], settings.expandCronJobPods),
    [map, settings.expandCronJobPods],
  );
  const activeOriginal = useMemo(
    () => visibleMap(original.nodes, original.edges),
    [original],
  );
  const displayed = useMemo(
    () => settings.expandCronJobPods
      ? { ...original, groups: new Map<string, string[]>(), membership: new Map<string, string>() }
      : groupCronJobs(activeOriginal.nodes, original.edges, expandedCronJobs),
    [original, activeOriginal, expandedCronJobs, settings.expandCronJobPods],
  );
  const graph = useMemo(() => visibleMap(displayed.nodes, displayed.edges), [displayed]);
  // The panel needs the unmerged rows: merging parallel edges for the map
  // keeps one pod's UID and would credit its traffic to the wrong replica.
  const graphEdges = useMemo(() => visibleEdges(original.nodes, original.edges), [original]);
  const matches = useMemo(() => searchNodes(activeOriginal.nodes, query), [activeOriginal.nodes, query]);
  const highlight = useMemo(
    () => (searchOpen && query ? new Set(matches.map((node) => node.id)) : undefined),
    [searchOpen, query, matches],
  );
  const activeCursor = Math.min(cursor, Math.max(matches.length - 1, 0));

  // Refresh can shrink the result list while the box is open. Clamp the
  // keyboard cursor so Enter always activates a row that is visibly selected.
  useEffect(() => {
    setCursor((current) => Math.min(current, Math.max(matches.length - 1, 0)));
  }, [matches.length]);

  const locate = useCallback((node: ServiceMapNode) => {
    const group = displayed.membership.get(node.id);
    if (group) setExpandedCronJobs((current) => new Set([...current, group]));
    setQuery(nodeLabel(node));
    setSearchOpen(false);
    setCursor(0);
    // A hit is a jump, and a lens on the previous node would hide it.
    setFocus(false);
    dashboardStore.setMapNode(node.id);
    setCenter((previous) => ({ id: node.id, nonce: (previous?.nonce ?? 0) + 1 }));
  }, [displayed.membership]);

  // A result list that stays open after the reader has moved on covers the map
  // it was opened to explain. Any press outside the box dismisses it.
  useEffect(() => {
    if (!searchOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest("[data-map-search]")) return;
      setSearchOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [searchOpen]);

  // `/` and Ctrl/Cmd-K reach the box from anywhere on the page, the way they do
  // in every tool with a canvas of things. A keystroke that starts inside a
  // control belongs to that control.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      const target = event.target as HTMLElement | null;
      // A keystroke that starts in a control (or inside the open panel/dialog)
      // belongs to that control. Stealing `/` from a focused button moved focus
      // out of the panel and closed/confused the interaction.
      if (
        target?.closest?.(
          "input, textarea, select, [contenteditable='true'], button, a, [role='button'], [role='dialog'], [role='tab'], [role='option']",
        )
      ) {
        return;
      }
      const wantsSearch =
        event.key === "/" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k");
      if (!wantsSearch) return;
      event.preventDefault();
      searchInput.current?.focus();
      searchInput.current?.select();
      setSearchOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const byId = useMemo(
    () => new Map<string, ServiceMapNode>([...original.nodes, ...displayed.nodes].map((node) => [node.id, node])),
    [original, displayed],
  );

  // Cross-view links can target a CronJob currently inside a collapsed group.
  useEffect(() => {
    const group = selected ? displayed.membership.get(selected) : undefined;
    if (group && !expandedCronJobs.has(group)) {
      setExpandedCronJobs((current) => new Set([...current, group]));
    }
  }, [selected, displayed.membership, expandedCronJobs]);

  // A refresh can drop the node the panel is showing (the window moved, the
  // workload went away). Closing the panel is the honest reaction: the numbers
  // it would keep displaying describe a node that is no longer on the map.
  useEffect(() => {
    // While a map is still loading there is nothing to check the selection
    // against; clearing it here would drop a node supplied by a deep link or
    // a cross-view jump before the first map payload arrives.
    if (map && selected && !byId.has(selected)) {
      dashboardStore.setMapNode(null);
      setFocus(false);
    }
  }, [map, byId, selected]);

  // A cross-view jump asks the canvas to bring the node into view. Wait until
  // the map has it (the payload may still be loading) and apply each nonce once.
  useEffect(() => {
    const nonce = state.mapCenterNonce;
    if (!nonce || nonce === centeredNonce.current) return;
    const node = selected ? byId.get(selected) : undefined;
    if (!node) return;
    centeredNonce.current = nonce;
    setCenter((previous) => ({ id: node.id, nonce: (previous?.nonce ?? 0) + 1 }));
  }, [state.mapCenterNonce, selected, byId]);

  const onSelect = useCallback((id: string | null) => {
    if (id && displayed.groups.has(id) && !expandedCronJobs.has(id)) {
      setExpandedCronJobs((current) => new Set([...current, id]));
      dashboardStore.setMapNode(null);
      setFocus(false);
      return;
    }
    dashboardStore.setMapNode(id);
    // Focus is a lens on one node; without that node there is nothing to look
    // through, so clearing the selection also drops the lens.
    if (!id) setFocus(false);
  }, [displayed.groups, expandedCronJobs]);

  const onSelectRequired = useCallback((id: string) => {
    dashboardStore.setMapNode(id);
  }, []);

  const close = useCallback(() => {
    dashboardStore.setMapNode(null);
    setFocus(false);
  }, []);

  // The sheet covers the bottom part of the map. The canvas needs that number
  // to centre a search hit or fit a focused drawing where it can be seen, so
  // the panel reports its height whenever it changes.
  const [panelHeight, setPanelHeight] = useState(0);
  // Which kind the legend is spotlighting: null means "show the whole graph".
  const [kindFilter, setKindFilter] = useState<string | null>(null);
  const onPanelLayout = useCallback((height: number, open: boolean) => {
    setPanelHeight((previous) => {
      const next = open ? height : 0;
      return previous === next ? previous : next;
    });
  }, []);

  // Pinned to the payload, not recomputed per render: a relative range moves
  // with the clock, and a window that changes on every render would make the
  // panel's data hook re-query in a loop. Declared before the empty-state
  // return so the hook order does not change when the first payload lands.
  const time = useDashboard();
  const range = useMemo(
    () => (map ? dashboardStore.resolveWindow() : { from: 0, until: 0 }),
    // The window must be recomputed when the *time* changes, not only when a
    // payload arrives: a snapshot request went out with the previous window
    // because `map` was still null on the render where the mode changed, and
    // the panel then showed "no traffic" for a minute that had traffic.
    [map, time.mode, time.range, time.domainFrom, time.domainUntil, time.fromNs, time.untilNs],
  );

  if (!map) {
    // A query in flight is not an empty map. Saying "no service map yet" while
    // the first window is still being read turned a slow tenant into a broken
    // one; the elapsed counter says which is which.
    if (state.loading) {
      return <QueryProgress height={560} label={t("Building the service map…")} />;
    }
    return (
      <EmptyState
        info={
          state.empty
            ? {
                ...state.empty,
                title: t(state.empty.title),
                hint: t(state.empty.hint),
              }
            : {
                title: t("No service map yet"),
                hint: t(
                  "The map is built by the agent from the pods' TCP tables and stored with the profiles.",
                ),
              }
        }
      />
    );
  }

  const windowSec = Math.max(1, (range.until - range.from) / 1e9);
  // The header describes the graph on screen: idle inventory and zero-traffic
  // rows are omitted from the drawing, so they must not inflate these counts.
  const totalConnections = graph.edges.reduce((sum, edge) => sum + (edge.connections ?? 0), 0);
  const workloads = graph.nodes.filter((node) => node.kind === "workload").length;
  const services = graph.nodes.filter((node) => node.kind === "service").length;
  const selectedNode = selected ? (byId.get(selected) ?? null) : null;
  const cpuOfSelected = selectedNode?.cpu_ns ?? 0;

  return (
    <div className="relative flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <GlassCard
          data-testid="map-summary"
          material="tinted"
          surface="liquid"
          className="glass-raised min-w-0 max-w-full rounded-full border border-border bg-(--glass-raised-fill) px-3.5 py-2 text-xs font-medium tabular-nums text-foreground"
        >
          {workloads} {t("workloads")} · {services} {t("services")} · {graph.edges.length}{" "}
          {t("edges")} · {formatCount(totalConnections)} {t("new connections")}
        </GlassCard>
        {/* Search: the only way to find one card among sixty without reading
            sixty cards. The list opens over the map, not over the legend. */}
        <div className="relative w-full sm:w-64" data-testid="map-search-wrap" data-map-search="">
          <GlassInput
            size="sm"
            start={<Search />}
            clearable={false}
            material="tinted"
            className="glass-raised glass-field-raised w-full bg-(--glass-field-fill) pr-8! text-foreground"
            ref={searchInput}
            id="map-search"
            data-testid="map-search"
            value={query}
            role="combobox"
            aria-expanded={searchOpen && Boolean(query)}
            aria-controls="map-search-results"
            aria-autocomplete="list"
            aria-label={t("Find a node")}
            placeholder={t("Find a node")}
            onFocus={() => setSearchOpen(true)}
            onValueChange={(value) => {
              setQuery(value);
              setCursor(0);
              setSearchOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setCursor((current) => Math.min(current + 1, Math.max(matches.length - 1, 0)));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setCursor((current) => Math.max(current - 1, 0));
              } else if (event.key === "Enter") {
                const hit = matches[activeCursor] ?? matches[0];
                if (hit) {
                  event.preventDefault();
                  locate(hit);
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                // NodePanel listens on window for Escape; without stopping
                // propagation, clearing the search also closed the panel.
                event.stopPropagation();
                if (query) setQuery("");
                else setSearchOpen(false);
                searchInput.current?.blur();
              }
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={t("Clear search")}
              className="glass-quiet-control absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery("");
                setSearchOpen(false);
                searchInput.current?.focus();
              }}
            >
              <X className="size-3" />
            </button>
          ) : (
            <kbd className="glass-detail-inset pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-md border px-1.5 font-mono text-[10px] text-muted-foreground">
              /
            </kbd>
          )}

          {searchOpen && query ? (
            <div
              id="map-search-results"
              role="listbox"
              aria-label={t("Find a node")}
              className="glass-surface glass-sheet absolute right-0 top-full z-40 mt-1 w-full overflow-hidden border p-1.5"
            >
              {matches.length ? (
                matches.map((node, index) => (
                  <button
                    key={node.id}
                    type="button"
                    role="option"
                    aria-selected={index === activeCursor}
                    data-testid="map-search-hit"
                    className={cn(
                      "glass-list-row flex w-full items-baseline gap-2 rounded-xl px-3 py-2 text-left text-xs",
                      index === activeCursor ? "bg-accent text-foreground" : "text-foreground/80",
                    )}
                    onPointerEnter={() => setCursor(index)}
                    onClick={() => locate(node)}
                  >
                    <span className="min-w-0 flex-1 truncate">{nodeLabel(node)}</span>
                    <span className="shrink-0 truncate font-mono text-[9px] text-muted-foreground">
                      {node.namespace || node.kind}
                    </span>
                  </button>
                ))
              ) : (
                <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
                  {t("No node matches")}
                </p>
              )}
            </div>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <button
          type="button"
          className="glass-quiet-control flex items-center gap-1 rounded-full px-2 py-1 outline-none aria-pressed:bg-primary/14 aria-pressed:text-primary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-pressed={kindFilter === "workload"}
          data-testid="map-kind-workload"
          onClick={() => setKindFilter((current) => (current === "workload" ? null : "workload"))}
          title={t("Spotlight the workloads")}
        >
          <LegendSwatch kind="workload" />
          {t("workload")}
        </button>
        <button
          type="button"
          className="glass-quiet-control flex items-center gap-1 rounded-full px-2 py-1 outline-none aria-pressed:bg-primary/14 aria-pressed:text-primary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-pressed={kindFilter === "service"}
          data-testid="map-kind-service"
          onClick={() => setKindFilter((current) => (current === "service" ? null : "service"))}
          title={t("Spotlight the ClusterIP services")}
        >
          <LegendSwatch kind="service" />
          ClusterIP
        </button>
        <button
          type="button"
          className="glass-quiet-control flex items-center gap-1 rounded-full px-2 py-1 outline-none aria-pressed:bg-primary/14 aria-pressed:text-primary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-pressed={kindFilter === "external"}
          data-testid="map-kind-external"
          onClick={() => setKindFilter((current) => (current === "external" ? null : "external"))}
          title={t("Spotlight the external destinations")}
        >
          <LegendSwatch kind="external" />
          {t("external")}
        </button>
        {/* A divider, because the swatches before it describe nodes and the
            samples after it describe the lines between them: two different
            questions that would otherwise read as one long row. */}
        <span aria-hidden="true" className="h-3 w-px bg-border" />
        {/* The edge key. Four inks, in the order a reader meets them: an
            ordinary hop, the hops of whatever is selected, a retransmit
            warning, and a call that leaves the cluster. The samples are drawn
            from the same constants the canvas strokes with, so the legend
            cannot end up describing a style the map no longer draws. */}
        <span
          className="flex items-center gap-2"
          role="group"
          aria-label={t("Edge legend")}
          data-testid="map-edge-legend"
        >
          <EdgeSample tone="idle" label={t("call")} />
          <EdgeSample tone="emphasis" label={t("selected")} />
          <EdgeSample tone="warn" label={t("retransmit")} />
          <EdgeSample tone="external" label={t("outside")} />
        </span>
        <span className="flex items-center gap-1">
          <StatusGlyphLegend tone="ok" />
          {t("all ready")}
        </span>
        <span className="flex items-center gap-1">
          <StatusGlyphLegend tone="warn" />
          {t("degraded")}
        </span>
        <span className="flex items-center gap-1">
          <StatusGlyphLegend tone="muted" />
          {t("no replicas")}
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-[2px] w-4 rounded bg-[#f2a65a]" />
          CPU
        </span>
        <span className="text-muted-foreground/70">
          {t("arrow = direction · width = traffic")}
        </span>
        {map.truncated ? <Badge variant="secondary">{t("clipped to 600 nodes")}</Badge> : null}
        {expandedCronJobs.size > 0 ? (
          <button type="button" className="rounded px-1 hover:text-foreground"
            onClick={() => { setExpandedCronJobs(new Set()); close(); }}>
            {t("Collapse CronJobs")}
          </button>
        ) : null}
        {selectedNode ? (
          <span className="flex items-center gap-2 text-[10px]">
            <span className="text-foreground">{nodeLabel(selectedNode)}</span>
            {cpuOfSelected ? <span>· CPU {formatDuration(cpuOfSelected)}</span> : null}
            <span>
              · {selectedNode.connections ?? 0} {t("connections")}
            </span>
          </span>
        ) : null}
      </div>

      <div className="min-h-64 flex-1 md:min-h-0" data-testid="service-map-canvas">
        <ServiceGraph
          nodes={graph.nodes}
          edges={graph.edges}
          windowSec={windowSec}
          selected={selected}
          onSelect={onSelect}
          focus={focus}
          onFocusChange={setFocus}
          center={center}
          highlight={highlight}
          highlightKind={kindFilter}
          insetBottom={panelHeight}
        />
      </div>

      <NodePanel
        node={selectedNode}
        nodes={byId}
        edges={graphEdges}
        range={range}
        onSelect={onSelectRequired}
        onClose={close}
        focus={focus && Boolean(selectedNode)}
        onFocusChange={setFocus}
        onLayout={onPanelLayout}
      />
    </div>
  );
}
