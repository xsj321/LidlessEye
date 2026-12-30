"use client";

// The panel behind a click.
//
// It slides up from the bottom over the map instead of replacing it: the
// operator usually wants to keep the topology in view while reading one node,
// and a modal would hide exactly the context the numbers are about. A bottom
// sheet keeps the left and right halves of the map readable, which a right
// drawer did not: on a wide monitor the interesting edge usually ran under it.
//
// Layout, left to right: one hop of the neighbourhood (the same cards and edges
// as the map, so the jump from "here" to "there" is a click) and then the seven
// tabs. The neighbourhood is the reason the panel is a sheet and not a page:
// walking the graph one hop at a time is the common path, and every tab
// re-queries for the node now in focus.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Crosshair, GripHorizontal, GripVertical, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { GlassLens } from "@/components/liquid-glass/glass-lens";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useT } from "@/lib/i18n";
import { api } from "@/lib/api";
import { dashboardStore } from "@/lib/store";
import { KIND, healthTone, nodeLabel } from "@/lib/servicemap-graph";
import { iso } from "@/lib/time";
import type { ServiceInstance, ServiceMapEdge, ServiceMapNode } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

import { Neighborhood } from "./neighborhood";
import {
  CpuTab,
  DnsTab,
  InstanceTab,
  MemoryTab,
  NetTab,
  ProfilingTab,
  SloTab,
  SqlTab,
} from "./panel-tabs";
import type { TabProps } from "./panel-tabs";
import { useNodeData } from "./use-node-data";
import type { NodeTab } from "./use-node-data";

const TABS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "slo", label: "SLO" },
  { value: "instances", label: "Instances" },
  { value: "sql", label: "SQL" },
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
  { value: "net", label: "Net" },
  { value: "dns", label: "DNS" },
  { value: "profiling", label: "Profiling" },
];

const TONE_TEXT = {
  ok: "text-[#6fce9b]",
  warn: "text-primary",
  muted: "text-muted-foreground",
};

// The sheet is resized by dragging its top edge. Height is a view preference
// like the histogram fold, so it lives in localStorage rather than the URL and
// survives a reload without changing what a shared link shows.
const HEIGHT_KEY = "lidlesseye.map.panel.height";
const DEFAULT_HEIGHT_FRACTION = 0.5;
const MIN_HEIGHT = 240;
const HEADER_KEEP_FREE = 160;

// The neighbourhood takes a third of the sheet by default: three columns of
// cards need about that much, and the tabs get the rest for charts. The split
// is draggable and the pane can be folded away entirely.
const SPLIT_KEY = "lidlesseye.map.panel.split";
const DEFAULT_SPLIT = 1 / 3;
const MIN_SPLIT = 0.18;
const MAX_SPLIT = 0.62;
/**
 * Peers read at the same time. The old loop waited for each answer before it
 * asked the next question, so a workload with a dozen callers spent
 * `12 × round-trip` in the progress state. Six in flight cuts that wait
 * without letting a busy hub fire a hundred requests at once.
 */
const NEIGHBOUR_CONCURRENCY = 6;
const NO_SETTLED: ReadonlySet<string> = new Set();

function clampedHeight(value: number): number {
  if (typeof window === "undefined") return 480;
  const max = Math.max(MIN_HEIGHT, window.innerHeight - HEADER_KEEP_FREE);
  return Math.round(Math.min(max, Math.max(MIN_HEIGHT, value)));
}

function storedHeight(): number {
  if (typeof window === "undefined") return 480;
  try {
    const value = Number(window.localStorage.getItem(HEIGHT_KEY));
    if (Number.isFinite(value) && value > 0) return clampedHeight(value);
  } catch {
    // fall through to the default
  }
  return clampedHeight(window.innerHeight * DEFAULT_HEIGHT_FRACTION);
}

function storedSplit(): number {
  if (typeof window === "undefined") return DEFAULT_SPLIT;
  try {
    const value = Number(window.localStorage.getItem(SPLIT_KEY));
    if (Number.isFinite(value) && value > 0) {
      return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value));
    }
  } catch {
    // fall through to the default
  }
  return DEFAULT_SPLIT;
}

/**
 * What the neighbourhood draws while it is still reading its peers.
 *
 * The cards are sized by the pods behind them, so a peer whose answer lands
 * halfway through moves every card below it and every edge that ends on one.
 * That is the flicker, and the stray arrows: an edge measured against a layout
 * that no longer exists. Drawing nothing until the answers are in is the fix;
 * this bar is what says the pane is working rather than empty.
 */
function NeighbourProgress({
  peers,
  pending,
  progress,
}: {
  peers: number;
  pending: number;
  progress: number;
}) {
  const t = useT();
  return (
    <div
      data-testid="map-neighborhood-progress"
      data-pending={pending}
      role="status"
      aria-live="polite"
      className="flex flex-col gap-2 px-1 py-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium">{t("Waiting for the neighbourhood")}</span>
        <span className="font-mono text-[10px] text-muted-foreground">
          {peers - pending}/{peers}
        </span>
      </div>
      <Progress value={progress} aria-label={t("Waiting for the neighbourhood")} />
      <p className="text-[10px] text-muted-foreground">
        {t("Drawing once every peer is in")}
      </p>
    </div>
  );
}

/**
 * Stand-in for a tab that has not got its payload yet.
 *
 * ECharts animates from whatever option it already holds, so a chart mounted on
 * an empty series and re-fed as answers arrive re-animates on every feed. That
 * is the flicker in the trend charts. Mounting the chart once, on settled data,
 * costs one bar-shaped wait instead.
 */
function PanelProgress({
  label,
  progress,
  testId,
}: {
  label: string;
  progress: number | null;
  testId: string;
}) {
  const t = useT();
  return (
    <div
      data-testid={testId}
      role="status"
      aria-live="polite"
      className="flex flex-col gap-2 py-6"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium">{t(label)}</span>
        {progress === null ? null : (
          <span className="font-mono text-[10px] text-muted-foreground">{progress}%</span>
        )}
      </div>
      <Progress value={progress ?? null} aria-label={t(label)} />
      <p className="text-[10px] text-muted-foreground">
        {t("Drawing once the data is in")}
      </p>
    </div>
  );
}

export interface NodePanelProps {
  node: ServiceMapNode | null;
  nodes: Map<string, ServiceMapNode>;
  edges: ServiceMapEdge[];
  /** Query window, shared with the map and the flamegraph. */
  range: { from: number; until: number };
  onSelect: (id: string) => void;
  onClose: () => void;
  /** The map behind the drawer is limited to this node and its neighbours. */
  focus: boolean;
  onFocusChange: (focus: boolean) => void;
  /**
   * How much of the window the sheet covers, and whether it is open. The map
   * fits and centres against the part it can actually be seen in; without this,
   * a search hit lands under the sheet.
   */
  onLayout?: (height: number, open: boolean) => void;
}

export function NodePanel({
  node,
  nodes,
  edges,
  range,
  onSelect,
  onClose,
  focus,
  onFocusChange,
  onLayout,
}: NodePanelProps) {
  const t = useT();
  const dashboard = useDashboard();
  // The last node stays mounted while the panel slides out, so the drawer does
  // not empty itself in the middle of its own animation.
  const [shown, setShown] = useState<ServiceMapNode | null>(node);
  useEffect(() => {
    if (node) setShown(node);
  }, [node]);

  const current = node ?? shown;
  const open = Boolean(node);
  // Tabs drive which request the data hook makes. Opening a node starts on the
  // cheap history answer; profiles, DNS and flamegraphs load only when their
  // own tab is selected instead of holding every tab behind one spinner.
  const [tab, setTab] = useState<string>(() => {
    // A jump from SQL names its tab before the panel mounts; starting on it
    // avoids a throwaway SLO request while the effect below consumes the token.
    const snapshot = dashboardStore.getSnapshot();
    return snapshot.mapTab || "slo";
  });
  // Which node the effect below has already initialized its tab for. Strict
  // mode runs effects twice; without this the second run sees the already
  // consumed request and snaps a SQL jump back to SLO.
  const tabNode = useRef<string | null>(null);
  useEffect(() => {
    // The panel stays mounted while its node loads; do not consume the tab
    // request before the node it belongs to is actually on screen.
    if (!open || !current) {
      tabNode.current = null;
      return;
    }
    // A jump from SQL names the tab it wants (SQL); a plain map selection
    // starts at the cheap SLO overview.
    const snapshot = dashboardStore.getSnapshot();
    if (snapshot.mapTab) {
      setTab(snapshot.mapTab);
      dashboardStore.consumeMapTab(snapshot.mapTabToken);
      tabNode.current = current.id;
      return;
    }
    if (tabNode.current !== current.id) {
      setTab("slo");
      tabNode.current = current.id;
    }
  }, [current?.id, dashboard.mapTabToken, open]);
  const data = useNodeData(current, range, tab as NodeTab);
  // Memory profiling is not something to switch on for the cluster, so the
  // answer is per workload and the switch for the node that is open is drawn
  // from the same list every agent polls.
  const [directives, setDirectives] = useState<string[]>([]);
  // One switch: the Go heap reader. It is off until it is switched on here,
  // because reading a heap stops that process's scheduler for a few
  // milliseconds on every flush. The JVM and native readers were removed after
  // measurement -- they cost far more than the profile was worth.
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const workload = current?.id ?? "";
  const memoryOn = workload !== "" && directives.includes(workload);
  useEffect(() => {
    let cancelled = false;
    api
      .profilingDirectives()
      .then((reply) => {
        if (cancelled) return;
        setDirectives(reply.workloads ?? []);
      })
      .catch(() => {
        /* the switch stays off; the panel is still usable */
      });
    return () => {
      cancelled = true;
    };
  }, [workload]);
  const applyDirective = useCallback(
    async (enabled: boolean) => {
      if (!workload) return;
      setSaving(true);
      try {
        const reply = await api.setProfilingDirective(workload, enabled, "go_heap");
        setDirectives(reply.workloads ?? []);
      } catch {
        /* the list is re-read on the next open; nothing to undo locally */
      } finally {
        setSaving(false);
        setConfirming(false);
      }
    },
    [workload],
  );
  const panel = useRef<HTMLElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  // Portal the drawer to the body so it spans the whole viewport rather than
  // the map card's box; the toolbar and time bar stay visible behind it.
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setPortalRoot(document.body);
  }, []);

  const [height, setHeight] = useState(480);
  const heightRef = useRef(480);
  const [split, setSplit] = useState(DEFAULT_SPLIT);
  const splitRef = useRef(DEFAULT_SPLIT);
  const [collapsed, setCollapsed] = useState(false);
  // Two independent drags share one "is the sheet mid-drag" flag: the slide
  // transition has to be off while either edge follows the pointer.
  const [resizing, setResizing] = useState(false);
  const drag = useRef<
    | null
    | { kind: "height"; startY: number; start: number }
    | { kind: "split"; startX: number; start: number; span: number }
  >(null);
  const pane = useRef<HTMLDivElement | null>(null);
  const splitRow = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const nextHeight = storedHeight();
    heightRef.current = nextHeight;
    setHeight(nextHeight);
    const nextSplit = storedSplit();
    splitRef.current = nextSplit;
    setSplit(nextSplit);
  }, []);

  const applyHeight = (value: number) => {
    const next = clampedHeight(value);
    heightRef.current = next;
    setHeight(next);
  };

  const applySplit = (value: number) => {
    const next = Math.round(Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value)) * 1000) / 1000;
    splitRef.current = next;
    setSplit(next);
  };

  // Reported once per change rather than per frame: the map only needs the
  // final height to know which part of itself is visible.
  useEffect(() => {
    onLayout?.(height, open);
  }, [onLayout, height, open]);

  const persist = (key: string, value: number) => {
    try {
      window.localStorage.setItem(key, String(value));
    } catch {
      // Storage is optional; the in-memory size still applies this session.
    }
  };

  // The top edge: dragging up grows the sheet, and the height it was left at
  // is remembered for the next node.
  const onHeightDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { kind: "height", startY: event.clientY, start: heightRef.current };
    setResizing(true);
  };

  const onHeightMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.kind !== "height") return;
    applyHeight(current.start + (current.startY - event.clientY));
  };

  const onHeightEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.kind !== "height") return;
    drag.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    persist(HEIGHT_KEY, heightRef.current);
  };

  const onHeightKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 96 : 32;
    if (event.key === "ArrowUp") applyHeight(heightRef.current + step);
    else if (event.key === "ArrowDown") applyHeight(heightRef.current - step);
    else if (event.key === "Home") applyHeight(storedHeight());
    else return;
    event.preventDefault();
    persist(HEIGHT_KEY, heightRef.current);
  };

  // The divider between the neighbourhood and the tabs moves inside the full
  // row, so measure the row (not the pane that grows with the split) once at
  // grab time. The split follows the pointer without re-measuring per move.
  const onSplitDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const box = splitRow.current?.getBoundingClientRect();
    const span = box?.width ?? window.innerWidth;
    drag.current = { kind: "split", startX: event.clientX, start: splitRef.current, span };
    setResizing(true);
  };

  const onSplitMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.kind !== "split") return;
    applySplit(current.start + (event.clientX - current.startX) / Math.max(1, current.span));
  };

  const onSplitEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.kind !== "split") return;
    drag.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    persist(SPLIT_KEY, splitRef.current);
  };

  const onSplitKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.08 : 0.03;
    if (event.key === "ArrowLeft") applySplit(splitRef.current - step);
    else if (event.key === "ArrowRight") applySplit(splitRef.current + step);
    else if (event.key === "Home") applySplit(DEFAULT_SPLIT);
    else return;
    event.preventDefault();
    persist(SPLIT_KEY, splitRef.current);
  };

  // Focus follows the panel, both ways. Opening moves focus into the drawer so
  // the next Tab presses land in the content the click just revealed; closing
  // puts it back on the card that opened it, because a keyboard user who
  // dismissed the panel was standing there.
  useEffect(() => {
    if (open) {
      returnTo.current = document.activeElement as HTMLElement | null;
      panel.current?.focus({ preventScroll: true });
    } else {
      const target = returnTo.current;
      returnTo.current = null;
      if (target && document.contains(target)) target.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const windowSec = Math.max(1, (range.until - range.from) / 1e9);

  const inbound = current
    ? edges.filter((edge) => edge.server === current.id)
    : [];
  const outbound = current
    ? edges.filter((edge) => edge.client === current.id)
    : [];

  // The graph and the history can each carry replicas missing from the other.
  const detailed = useMemo<ServiceMapNode | null>(() => current ? {
    ...current,
    instances: Array.from(new Map(
      [...(current.instances ?? []), ...data.instances].map((instance) => [instance.uid, instance]),
    ).values()),
    containers: [...new Set([...(current.containers ?? []), ...data.containers])],
  } : null, [current, data.instances, data.containers]);

  // The map payload carries counts, not pod names, so the neighbourhood used to
  // draw every workload as one card. Fetch one hop's details and hand the
  // drawing a node map that knows its pods; a daemonset with eleven pods then
  // shows eleven cards, which is the point of opening its neighbourhood.
  const neighbourIds = useMemo(() => {
    if (!current) return [];
    const ids = new Set<string>();
    for (const edge of edges) {
      if (edge.server === current.id) ids.add(edge.client);
      if (edge.client === current.id) ids.add(edge.server);
    }
    return [...ids].filter((id) => nodes.has(id));
  }, [current, edges, nodes]);

  const [neighbourDetail, setNeighbourDetail] = useState<
    Record<string, { instances: ServiceInstance[]; containers: string[] }>
  >({});
  // The node id whose neighbourhood has finished its first read. On an
  // auto-refresh the same node keeps its drawing while peers are re-read,
  // instead of being unmounted for the progress bar and then rebuilt/fitted
  // again — that remount was a visible flash in the middle of a drag.
  const [drawnNeighbour, setDrawnNeighbour] = useState<string | null>(null);
  // While a drag is in flight the neighbourhood freezes its inputs. A refresh
  // that lands mid-gesture must not move cards or edges under the pointer.
  const [neighbourInteracting, setNeighbourInteracting] = useState(false);
  // Peers the loop has finished with, empty answer included. Without this an
  // id whose history carries no pods stays "missing" forever: every settled
  // answer re-ran the effect, found it missing again and started another
  // query, so a busy node issued its neighbour requests in a loop and the
  // drawing kept re-rendering underneath the operator.
  const [neighbourSettled, setNeighbourSettled] = useState<ReadonlySet<string>>(
    () => NO_SETTLED,
  );
  // The effect below must not list the settled set in its dependencies: every
  // settled answer would re-run it, tear down the shared AbortController and
  // restart the workers. The ref is the authoritative record for deciding what
  // still needs asking; the state exists only so progress renders.
  const settledRef = useRef<Set<string>>(new Set());
  const inflightRef = useRef<Set<string>>(new Set());

  // A different node or window is a different set of peers; the answers for
  // the previous one are still valid cache entries, but they are not this
  // node's progress.
  useEffect(() => {
    settledRef.current = new Set();
    inflightRef.current = new Set();
    setNeighbourSettled(NO_SETTLED);
    setDrawnNeighbour(null);
  }, [current?.id]);

  useEffect(() => {
    // The window moved, not the node: the old drawing stays on screen while
    // this round refreshes in the background.
    settledRef.current = new Set();
    inflightRef.current = new Set();
    setNeighbourSettled(NO_SETTLED);
  }, [range.from, range.until]);

  useEffect(() => {
    if (!current || !open) return;
    const controller = new AbortController();
    const params = { from: iso(range.from), until: iso(range.until), buckets: 72 };
    const missing = neighbourIds.filter(
      (id) => !settledRef.current.has(id) && !inflightRef.current.has(id),
    );
    if (missing.length === 0) return;
    // Bounded concurrency instead of one-at-a-time: the old loop spent
    // `peers × round-trip` in the progress state, which on a hub with a dozen
    // callers is the whole wait the operator sees. Six in flight keeps the
    // drawer busy without turning a busy hub into a hundred simultaneous
    // node queries.
    for (const id of missing) inflightRef.current.add(id);
    void (async () => {
      const fresh = new Map<string, { instances: ServiceInstance[]; containers: string[] }>();
      let next = 0;
      const worker = async () => {
        for (;;) {
          if (controller.signal.aborted) return;
          const id = missing[next];
          next += 1;
          if (id === undefined) return;
          let settled: { instances: ServiceInstance[]; containers: string[] } | null = null;
          try {
            const payload = await api.serviceMapHistory(
              { ...params, node: id },
              controller.signal,
            );
            const instances = payload.instances ?? [];
            if (instances.length > 0) {
              settled = { instances, containers: payload.containers ?? [] };
            }
          } catch {
            // Superseded or gone. Marked settled anyway: the next open asks
            // again, and one failed peer must not hold the drawing back.
          }
          inflightRef.current.delete(id);
          if (controller.signal.aborted) return;
          if (settled) fresh.set(id, settled);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(NEIGHBOUR_CONCURRENCY, missing.length) }, () => worker()),
      );
      if (controller.signal.aborted) return;
      // Commit the whole round at once. Publishing each peer separately made
      // the card layout (and every edge endpoint) move once per answer.
      if (fresh.size > 0) {
        const additions = Object.fromEntries(fresh);
        setNeighbourDetail((previous) => ({ ...previous, ...additions }));
      }
      for (const id of missing) settledRef.current.add(id);
      setNeighbourSettled((previous) => {
        const nextSettled = new Set(previous);
        for (const id of missing) nextSettled.add(id);
        return nextSettled;
      });
    })();
    return () => {
      controller.abort();
      for (const id of missing) inflightRef.current.delete(id);
    };
  }, [current, open, neighbourIds, range.from, range.until]);

  const nodesWithDetail = useMemo(() => {
    const merged = new Map(nodes);
    if (current && detailed) {
      merged.set(current.id, {
        ...(nodes.get(current.id) ?? detailed),
        instances: detailed.instances ?? [],
        containers: detailed.containers ?? [],
      });
    }
    for (const [id, extra] of Object.entries(neighbourDetail)) {
      const base = merged.get(id);
      if (base) merged.set(id, {
        ...base,
        instances: Array.from(new Map(
          [...(base.instances ?? []), ...extra.instances].map((instance) => [instance.uid, instance]),
        ).values()),
        containers: [...new Set([...(base.containers ?? []), ...extra.containers])],
      });
    }
    return merged;
  }, [nodes, current, detailed, neighbourDetail]);

  const tabProps: TabProps | null = current
    ? {
        node: detailed ?? current,
        data,
        inbound,
        outbound,
        windowSec,
        nodes,
        onSelect,
        range,
      }
    : null;

  const palette = current ? (KIND[current.kind ?? "workload"] ?? KIND.workload) : KIND.workload;
  const pods = current?.pods ?? 0;
  const readyPods = Math.min(current?.ready ?? 0, pods);
  const tone = current ? healthTone(current) : "muted";

  // The neighbourhood draws every peer at the size its pods require, so a card
  // that gains a container row an inch taller moves the whole column and every
  // edge endpoint with it. Waiting for the peers is what stops the drawing from
  // being rebuilt under the reader; the bars below say how far along that is.
  const pendingPeers = neighbourIds.filter((id) => !neighbourSettled.has(id)).length;
  const peersSettled = pendingPeers === 0;
  const peerProgress = neighbourIds.length
    ? Math.round(((neighbourIds.length - pendingPeers) / neighbourIds.length) * 100)
    : 100;
  // First open of a node waits for every peer (so cards do not resize one by
  // one); later refreshes of that same node keep the drawing until the new
  // round lands. A node change resets drawnNeighbour and waits again.
  const showNeighbourhood =
    peersSettled || (current !== null && drawnNeighbour === current.id);

  useEffect(() => {
    if (current && peersSettled && drawnNeighbour !== current.id) {
      setDrawnNeighbour(current.id);
    }
  }, [current, peersSettled, drawnNeighbour]);

  // Freeze the drawing's inputs for the duration of a pan. The object is only
  // replaced when no drag is active; while it is active `latest` is ignored.
  const neighbourhoodInputs = current
    ? {
        node: detailed ?? current,
        nodes: nodesWithDetail,
        edges,
        windowSec,
      }
    : null;
  const frozenNeighbourhood = useRef(neighbourhoodInputs);
  if (!neighbourInteracting && neighbourhoodInputs) {
    frozenNeighbourhood.current = neighbourhoodInputs;
  }
  const shownNeighbourhood =
    neighbourInteracting && frozenNeighbourhood.current
      ? frozenNeighbourhood.current
      : neighbourhoodInputs;

  const panelNode = (
    <aside
      ref={panel}
      id="map-panel"
      role="dialog"
      // Not modal: the map stays live on purpose, so the reader can click the
      // next card without dismissing this one first. `aria-modal="false"` is
      // what tells assistive tech the rest of the page is still usable.
      aria-modal="false"
      aria-labelledby="map-panel-title"
      tabIndex={-1}
      data-testid="map-panel"
      data-state={open ? "open" : "closed"}
      data-height={height}
      data-split={split}
      data-neighborhood={collapsed ? "closed" : "open"}
      style={{ height }}
      // `inert` rather than only `aria-hidden`: the sheet is translated fully
      // off-screen, and without it every button inside it stays in the tab
      // order at a position nobody can see.
      inert={!open}
      className={cn(
        // `fixed` and the body portal give the sheet the full window width,
        // independent of how far down the page the map card happens to sit.
        "fixed inset-x-(--shell-gutter) bottom-(--shell-gutter) z-40 flex flex-col overflow-hidden",
        "glass-surface glass-sheet border",
        "outline-none",
        // Suppress the slide transition while dragging, or an edge lags the
        // pointer by one animation frame.
        !resizing &&
          "motion-safe:transition-transform motion-safe:duration-300 motion-safe:ease-[cubic-bezier(0.32,0.72,0,1)]",
        open ? "translate-y-0" : "pointer-events-none translate-y-[calc(100%+var(--shell-gutter))]",
      )}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("Resize node panel")}
        aria-valuemin={MIN_HEIGHT}
        aria-valuemax={typeof window === "undefined" ? 1280 : Math.max(MIN_HEIGHT, window.innerHeight - HEADER_KEEP_FREE)}
        aria-valuenow={height}
        tabIndex={open ? 0 : -1}
        data-testid="map-panel-resize"
        data-dragging={resizing ? "true" : "false"}
        title={t("Drag to resize · arrow keys to nudge")}
        onPointerDown={onHeightDown}
        onPointerMove={onHeightMove}
        onPointerUp={onHeightEnd}
        onPointerCancel={onHeightEnd}
        onKeyDown={onHeightKey}
        className={cn(
          "group absolute inset-x-0 top-0 z-10 flex h-3 cursor-row-resize touch-none items-center justify-center",
          "outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none flex h-4 w-11 items-center justify-center rounded-full border bg-card text-muted-foreground opacity-70 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        >
          <GripHorizontal className="h-3 w-4" />
        </span>
      </div>
      {current ? (
        <>
          <header className="flex items-start gap-2 border-b px-3 py-2.5">
            <span
              aria-hidden="true"
              className="mt-1 h-4 w-[3px] shrink-0 rounded-full"
              style={{ backgroundColor: palette.bar }}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span id="map-panel-title" className="truncate text-sm font-medium">
                  {nodeLabel(current)}
                </span>
                <Badge variant="secondary" className="shrink-0 text-[9px] uppercase">
                  {current.kind ?? "workload"}
                </Badge>
                {pods ? (
                  <span className={cn("shrink-0 font-mono text-[10px]", TONE_TEXT[tone])}>
                    {readyPods}/{pods}
                  </span>
                ) : null}
              </div>
              <div
                className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground"
                title={current.id}
              >
                {current.id}
              </div>
            </div>
            {/* Focus lives here rather than on the map: selecting a node is
                what opens this drawer, and the drawer covers the corner of the
                map where a floating control would sit. */}
            {/* Memory profiling is a per-workload decision with a cost the
                operator should see before it is switched on, so the switch
                asks first and says what it does. */}
            {/* The folding control lives next to the thing it folds. When the
                pane is hidden, the rail at the far left of the sheet body is
                the affordance to bring it back. */}
            <Button
              variant={memoryOn ? "secondary" : "ghost"}
              size="xs"
              data-testid="map-memory"
              aria-pressed={memoryOn}
              aria-label={t("Go heap profiling")}
              title={t("Read this workload's Go heap out of the runtime, every flush")}
              disabled={saving}
              onClick={() => {
                if (memoryOn) {
                  void applyDirective(false);
                } else {
                  setConfirming(true);
                }
              }}
              className="shrink-0 gap-1"
            >
              <span className="hidden sm:inline">{memoryOn ? t("Go heap: on") : t("Go heap")}</span>
            </Button>
            <Button
              variant={focus ? "secondary" : "ghost"}
              size="xs"
              data-testid="map-focus"
              aria-pressed={focus}
              aria-label={t("Focus on the selected node")}
              title={t("Focus: show only this node's neighbours")}
              onClick={() => onFocusChange(!focus)}
              className="shrink-0 gap-1"
            >
              <Crosshair />
              <span className="hidden sm:inline">{t("Focus")}</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              aria-label={t("Close panel")}
              data-testid="map-panel-close"
              onClick={onClose}
            >
              <X />
            </Button>
          </header>

          {/* The sheet is one row: the neighbourhood on the left, the tabs on
              the right. No rule under the map: the tab rail directly below
              already draws the boundary, and two rules one hairline apart read
              as a box inside a box rather than as two regions. */}
          <div ref={splitRow} className="flex min-h-0 flex-1">
            {collapsed ? (
              <button
                type="button"
                data-testid="map-neighborhood-toggle"
                aria-pressed={false}
                aria-label={t("Show the neighbourhood")}
                title={t("Show the neighbourhood")}
                onClick={() => setCollapsed(false)}
                className="flex w-8 shrink-0 flex-col items-center gap-2 border-r py-3 text-muted-foreground outline-none glass-hoverable transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight className="h-4 w-4" />
                <span
                  className="text-[9px] font-medium uppercase tracking-wide"
                  style={{ writingMode: "vertical-rl", textOrientation: "mixed" }}
                >
                  {t("Neighbours")}
                </span>
              </button>
            ) : null}
            {collapsed ? null : (
              <div
                ref={pane}
                data-testid="map-neighborhood-pane"
                className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-r"
                style={{ width: `${split * 100}%` }}
              >
                <div className="flex items-center justify-between border-b px-3 py-1">
                  <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {t("Neighbours")}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    data-testid="map-neighborhood-toggle"
                    aria-pressed={true}
                    aria-label={t("Fold the neighbourhood")}
                    title={t("Fold the neighbourhood")}
                    onClick={() => setCollapsed(true)}
                    className="h-6 w-6 p-0"
                  >
                    <ChevronLeft />
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
                  {showNeighbourhood && shownNeighbourhood ? (
                    <Neighborhood
                      node={shownNeighbourhood.node}
                      nodes={shownNeighbourhood.nodes}
                      edges={shownNeighbourhood.edges}
                      windowSec={shownNeighbourhood.windowSec}
                      onSelect={onSelect}
                      onInteractionChange={setNeighbourInteracting}
                    />
                  ) : (
                    <NeighbourProgress
                      peers={neighbourIds.length}
                      pending={pendingPeers}
                      progress={peerProgress}
                    />
                  )}
                </div>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("Resize neighbourhood")}
                  aria-valuemin={Math.round(MIN_SPLIT * 100)}
                  aria-valuemax={Math.round(MAX_SPLIT * 100)}
                  aria-valuenow={Math.round(split * 100)}
                  tabIndex={open ? 0 : -1}
                  data-testid="map-split-resize"
                  data-dragging={resizing ? "true" : "false"}
                  title={t("Drag to resize · arrow keys to nudge")}
                  onPointerDown={onSplitDown}
                  onPointerMove={onSplitMove}
                  onPointerUp={onSplitEnd}
                  onPointerCancel={onSplitEnd}
                  onKeyDown={onSplitKey}
                  className={cn(
                    "group absolute inset-y-0 -right-1 z-10 flex w-2 cursor-col-resize touch-none items-center justify-center",
                    "outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border opacity-60 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex h-8 w-4 items-center justify-center rounded-full border bg-card text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                  >
                    <GripVertical className="h-4 w-3" />
                  </span>
                </div>
              </div>
            )}

            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <Tabs
                value={tab}
                onValueChange={setTab}
                className="flex min-h-0 flex-1 flex-col gap-0"
              >
                <div className="overflow-x-auto border-b p-2">
                  <TabsList data-glass-host="" className="glass-control relative isolate h-8 min-w-full justify-start gap-0 rounded-xl border">
                    <GlassLens value={tab} />
                    {TABS.map((item) => (
                      <TabsTrigger
                        key={item.value}
                        value={item.value}
                        data-testid={`map-tab-${item.value}`}
                        className="flex-none rounded-lg px-2 text-[11px] data-[state=active]:border-transparent data-[state=active]:bg-transparent data-[state=active]:text-primary group-data-[variant=default]/tabs-list:data-[state=active]:shadow-none dark:data-[state=active]:border-transparent dark:data-[state=active]:bg-transparent dark:data-[state=active]:text-primary [[data-glass-traveling]_&]:text-foreground"
                      >
                        {tab === item.value && (
                          <span aria-hidden data-glass-highlight className="pointer-events-none absolute inset-0 rounded-lg bg-[color-mix(in_srgb,var(--primary)_22%,var(--card))] [[data-glass-moving]_&]:opacity-0" />
                        )}
                        <span className="relative z-20">{t(item.label)}</span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
                <ScrollArea className="min-h-0 flex-1">
                  <div className="p-3">
                    {tabProps ? (
                      <>
                        <TabsContent value="slo">
                          {data.tabSettled ? (
                            <SloTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="instances">
                          {data.tabSettled ? (
                            <InstanceTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-instances"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="sql">
                          <SqlTab {...tabProps} />
                        </TabsContent>
                        <TabsContent value="cpu">
                          {data.tabSettled ? (
                            <CpuTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-cpu"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="memory">
                          {data.tabSettled ? (
                            <MemoryTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-memory"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="net">
                          {data.tabSettled ? (
                            <NetTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-net"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="dns">
                          {data.tabSettled ? (
                            <DnsTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-dns"
                            />
                          )}
                        </TabsContent>
                        <TabsContent value="profiling">
                          {data.tabSettled ? (
                            <ProfilingTab {...tabProps} />
                          ) : (
                            <PanelProgress
                              label="Reading the node"
                              progress={data.progress}
                              testId="map-panel-progress-profiling"
                            />
                          )}
                        </TabsContent>
                      </>
                    ) : null}
                  </div>
                </ScrollArea>
              </Tabs>
            </div>
          </div>
          <Separator />
          <footer className="px-3 py-1.5 text-[9.5px] text-muted-foreground/70">
            {t("Window from the toolbar · the same one the flamegraph uses")}
          </footer>
          <Dialog open={confirming} onOpenChange={setConfirming}>
            <DialogContent className="max-w-md" data-testid="map-memory-confirm">
              <DialogHeader>
                <DialogTitle>{t("Read this workload's Go heap?")}</DialogTitle>
                <DialogDescription>
                  {t("Reading a Go heap asks the runtime for its profile on every flush. The target's scheduler stops for a few milliseconds while the buckets are read, and only Go processes are read.")}
                </DialogDescription>
              </DialogHeader>
              <ul className="list-disc space-y-1.5 pl-4 text-xs text-muted-foreground">
                <li>
                  {t("Nothing is injected and the process is not restarted: the runtime already samples allocations, and this reads that profile.")}
                </li>
                <li>
                  {t("Each flush reads the profile once, so the switch costs the target one short pause per flush instead of a permanent hook.")}
                </li>
                <li>
                  {t("Alloc and in-use bytes are the runtime's own numbers, scaled by its sampling rate; they are comparable between stacks, not exact totals.")}
                </li>
                <li>{t("It is off until it is switched on here, and only for this workload. The JVM and native readers were removed: they cost more than they were worth.")}</li>
              </ul>
              <DialogFooter>
                <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                  {t("Cancel")}
                </Button>
                <Button
                  size="sm"
                  data-testid="map-memory-enable"
                  disabled={saving}
                  onClick={() => void applyDirective(true)}
                >
                  {saving ? t("Switching on…") : t("Switch on")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </aside>
  );

  // Nothing is rendered during the static export; the drawer is hidden until
  // a node is selected, so rendering it on the server would add nothing.
  return portalRoot ? createPortal(panelNode, portalRoot) : null;
}
