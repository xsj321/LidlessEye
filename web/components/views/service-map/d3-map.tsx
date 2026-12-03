"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  select,
  zoom as d3Zoom,
  zoomIdentity,
  type Selection,
  type ZoomBehavior,
  type ZoomTransform,
} from "d3";

import type { ServiceMapEdge, ServiceMapNode } from "@/lib/types";

const CARD = { width: 218, height: 76, gapX: 120, gapY: 30, wrap: 8 };
const PAD = 56;

// Cards and edges read their colours from the CSS tokens so the light and dark
// themes stay in sync without shipping two renderers.
const KIND_FILL: Record<string, string> = {
  workload: "var(--card)",
  service: "var(--card)",
  external: "var(--card)",
};
const KIND_STROKE: Record<string, string> = {
  workload: "var(--border)",
  service: "var(--border)",
  external: "var(--border)",
};
const KIND_ACCENT: Record<string, string> = {
  workload: "var(--chart-1)",
  service: "var(--chart-2)",
  external: "var(--chart-5)",
};

type Box = { x: number; y: number; w: number; h: number };

function healthOf(node: ServiceMapNode): "healthy" | "degraded" | "unknown" | "external" {
  if (node.kind === "external") return "external";
  const pods = node.pods ?? 0;
  const ready = node.ready ?? 0;
  if (pods === 0) return "unknown";
  if (ready < pods) return "degraded";
  const retransmits = node.retransmits ?? 0;
  const connections = node.connections ?? 0;
  if (connections > 0 && retransmits / connections > 0.02) return "degraded";
  return "healthy";
}

const HEALTH_COLOR: Record<string, string> = {
  healthy: "var(--success)",
  degraded: "#d29922",
  unknown: "var(--faint)",
  external: "var(--chart-5)",
};

function layoutNodes(nodes: ServiceMapNode[], edges: ServiceMapEdge[]): Map<string, Box> {
  const boxes = new Map<string, Box>();
  const ids = new Set(nodes.map((node) => node.id));
  const level = new Map<string, number>(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, string[]>(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    if (!ids.has(edge.client) || !ids.has(edge.server)) continue;
    outgoing.get(edge.client)?.push(edge.server);
  }
  // Longest-path layering, capped so an unexpected cycle cannot push a node to infinity.
  for (let pass = 0; pass < 12; pass += 1) {
    let changed = false;
    for (const [client, targets] of outgoing) {
      const next = (level.get(client) ?? 0) + 1;
      for (const target of targets) {
        if ((level.get(target) ?? 0) < next && next <= 12) {
          level.set(target, next);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  // Normalise so the shallowest node sits in column 0.
  const minLevel = Math.min(...level.values());
  for (const [id, value] of level) level.set(id, value - minLevel);

  const columns = new Map<number, ServiceMapNode[]>();
  for (const node of nodes) {
    const column = level.get(node.id) ?? 0;
    const bucket = columns.get(column) ?? [];
    bucket.push(node);
    columns.set(column, bucket);
  }

  // One barycenter sweep: order each column by the average row of its predecessors.
  const row = new Map<string, number>();
  const sortedLevels = [...columns.keys()].sort((a, b) => a - b);
  for (const column of sortedLevels) {
    const bucket = columns.get(column) ?? [];
    bucket.sort((a, b) => {
      const weight = (node: ServiceMapNode) => {
        let sum = 0;
        let count = 0;
        for (const edge of edges) {
          const other = edge.server === node.id ? edge.client : edge.client === node.id ? edge.server : null;
          if (!other) continue;
          const value = row.get(other);
          if (value === undefined) continue;
          sum += value;
          count += 1;
        }
        return count === 0 ? Number.MAX_SAFE_INTEGER : sum / count;
      };
      return weight(a) - weight(b);
    });
    bucket.forEach((node, index) => row.set(node.id, index));
  }

  const largest = Math.max(1, ...sortedLevels.map((level) => (columns.get(level) ?? []).length));
  // Layered left-to-right flow, but each layer wraps into six-row blocks so a
  // 24-workload graph stays legible. A layer with more than six nodes takes
  // extra columns; the next layer starts after the widest of them.
  const ROWS_PER_BLOCK = 6;
  const gapY = CARD.height + CARD.gapY;
  const blockWidth = CARD.width + CARD.gapX;
  const maxRows = Math.min(largest, ROWS_PER_BLOCK);
  const totalHeight = (maxRows - 1) * gapY;
  let x = 0;
  for (const level of sortedLevels) {
    const levelNodes = columns.get(level) ?? [];
    if (levelNodes.length === 0) continue;
    const chunks = Math.ceil(levelNodes.length / ROWS_PER_BLOCK);
    levelNodes.forEach((node, index) => {
      const chunk = Math.floor(index / ROWS_PER_BLOCK);
      const rowIndex = index % ROWS_PER_BLOCK;
      const chunkRows = Math.min(ROWS_PER_BLOCK, levelNodes.length - chunk * ROWS_PER_BLOCK);
      const height = (chunkRows - 1) * gapY;
      boxes.set(node.id, {
        x: x + chunk * blockWidth,
        y: (totalHeight - height) / 2 + rowIndex * gapY,
        w: CARD.width,
        h: CARD.height,
      });
    });
    x += chunks * blockWidth;
  }
  return boxes;
}

function labelText(node: ServiceMapNode): string {
  if (node.kind === "external") return node.id;
  return node.workload || node.service || node.id;
}

function metaText(node: ServiceMapNode): string {
  if (node.kind === "external") return "external host";
  const namespace = node.namespace ? `${node.namespace} 路 ` : "";
  const pods = node.pods && node.pods > 0 ? `${node.ready ?? 0}/${node.pods} pods` : "no pods";
  return `${namespace}${pods}`;
}

function edgePath(from: Box, to: Box, lane = 0): string {
  const sx = from.x + from.w;
  const sy = from.y + from.h / 2;
  const tx = to.x;
  const ty = to.y + to.h / 2;
  if (tx <= sx) {
    // Backward hop: bow below the cards so it never crosses the column.
    const drop = Math.max(70, Math.abs(ty - sy) * 0.4) + lane * 5;
    const lift = Math.max(40, (tx - sx) * 0.5);
    return `M${sx},${sy} C${sx + lift},${sy + drop} ${tx - lift},${ty + drop} ${tx},${ty}`;
  }
  // Forward hops take the gutter between the two columns: out, down a free
  // lane, then into the target card from its left edge. Lanes keep parallel
  // edges apart instead of stacking them on one curve.
  const laneX = Math.min(sx + 24 + Math.min(lane, 24) * 3, tx - 20);
  const r = Math.min(10, Math.abs(ty - sy) / 2, laneX - sx);
  if (r < 2) return `M${sx},${sy} L${laneX},${sy} L${laneX},${ty} L${tx},${ty}`;
  const dir = ty >= sy ? 1 : -1;
  return [
    `M${sx},${sy}`,
    `L${laneX - r},${sy}`,
    `Q${laneX},${sy} ${laneX},${sy + dir * r}`,
    `L${laneX},${ty - dir * r}`,
    `Q${laneX},${ty} ${laneX + r},${ty}`,
    `L${tx},${ty}`,
  ].join(" ");
}

export type D3MapProps = {
  nodes: ServiceMapNode[];
  edges: ServiceMapEdge[];
  windowSec: number;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  highlightKind?: string | null;
  insetBottom?: number;
  focus?: boolean;
  center?: { id: string; nonce: number } | null;
  testId?: string;
};

type Exposed = {
  nodes: Array<{ id: string; screen: [number, number]; box: Box }>;
  edges: Array<{ client: string; server: string; width: number }>;
  screenOf: (id: string) => [number, number] | null;
  zoom: () => number;
  transform: () => { x: number; y: number; k: number };
  keyboardFocused: () => string | null;
  fitted: boolean;
};

declare global {
  interface Window {
    __d3Map?: Exposed;
  }
}

export function D3Map(props: D3MapProps) {
  const { nodes, edges, selected, onSelect, highlightKind = null, insetBottom = 0, center = null, focus = false } = props;
  const shown = useMemo(() => {
    if (!focus || !selected) return { nodes, edges };
    const keep = new Set<string>([selected]);
    const incident = edges.filter((edge) => edge.client === selected || edge.server === selected);
    for (const edge of incident) {
      keep.add(edge.client);
      keep.add(edge.server);
    }
    return { nodes: nodes.filter((node) => keep.has(node.id)), edges: incident };
  }, [focus, selected, nodes, edges]);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const worldRef = useRef<SVGGElement | null>(null);
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const transformRef = useRef<ZoomTransform>(zoomIdentity);
  const suppressClickRef = useRef(false);
  const boxesRef = useRef<Map<string, Box>>(new Map());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawHybridRef = useRef<(() => void) | null>(null);
  const sizeRef = useRef({ width: 0, height: 0 });
  const fittedRef = useRef(false);
  const structureRef = useRef("");
  const hoverRef = useRef<string | null>(null);
  const lastCenterRef = useRef(0);
  // Hovering an edge shows its numbers in a floating pill: edges are too thin
  // at the overview scale to carry inline labels without becoming noise.
  const [edgeTip, setEdgeTip] = useState<{ x: number; y: number; lines: string[] } | null>(null);
  // The canvas path has no per-card DOM, so selection and keyboard focus are
  // resolved in world coordinates instead of by event target.
  const kbFocusRef = useRef<string | null>(null);
  const [kbFocus, setKbFocus] = useState<string | null>(null);
  const hybridRef = useRef(false);
  const pickRef = useRef<(clientX: number, clientY: number) => ServiceMapNode | null>(() => null);
  const tipNodeRef = useRef<string | null>(null);

  const boxes = useMemo(() => layoutNodes(shown.nodes, shown.edges), [shown]);
  const hybrid = shown.nodes.length > 1500;
  hybridRef.current = hybrid;

  // Hit-test in world space: the inverse transform turns a pointer position
  // into the layout coordinates the canvas painted at.
  pickRef.current = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    const [worldX, worldY] = transformRef.current.invert([clientX - rect.left, clientY - rect.top]);
    for (const node of shown.nodes) {
      const box = boxesRef.current.get(node.id);
      if (!box) continue;
      if (worldX >= box.x && worldX <= box.x + box.w && worldY >= box.y && worldY <= box.y + box.h) {
        return node;
      }
    }
    return null;
  };

  function setKeyboardFocus(id: string | null) {
    kbFocusRef.current = id;
    setKbFocus(id);
  }

  // Every forward hop picks the gutter after its source column and a lane
  // inside it, so parallel edges stay parallel instead of collapsing into one
  // bundle that crosses cards.
  const lanes = useMemo(() => {
    const assigned = new Map<ServiceMapEdge, number>();
    const counters = new Map<number, number>();
    const xs = [...boxes.values()].map((box) => box.x);
    const minX = xs.length ? Math.min(...xs) : 0;
    const column = (id: string) => {
      const box = boxes.get(id);
      return box ? Math.round((box.x - minX) / (CARD.width + CARD.gapX)) : -1;
    };
    for (const edge of shown.edges) {
      const source = column(edge.client);
      const target = column(edge.server);
      if (source < 0 || target < 0) continue;
      const key = source === target ? -1 - source : source;
      const lane = counters.get(key) ?? 0;
      assigned.set(edge, lane);
      counters.set(key, lane + 1);
    }
    return assigned;
  }, [boxes, shown.edges]);

  // Zoom + pan, once per mount.
  useEffect(() => {
    const svg = svgRef.current;
    const world = worldRef.current;
    if (!svg || !world) return;
    const behaviour = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.08, 3])
      // Dragging is handled with a compositor-only preview below; letting d3
      // re-transform thousands of SVG cards on every pointermove is what made
      // a 10k-node pan run at 5 FPS.
      .filter((event) => (event as Event).type === "wheel")
      .on("start", (event) => {
        // A drag re-transform is the same expensive rasterise as a wheel tick,
        // so edges step aside for the duration of the gesture.
        if (!event.sourceEvent) return;
        svg.classList.add("d3-previewing");
      })
      .on("end", (event) => {
        if (!event.sourceEvent) return;
        svg.classList.remove("d3-previewing");
      })
      .on("zoom", (event) => {
        transformRef.current = event.transform;
        select(world).attr("transform", event.transform.toString());
        const scale = event.transform.k;
        if (svgRef.current) svgRef.current.dataset.zoom = String(scale);
        const showMeta = scale > 0.55;
        select(world).selectAll<SVGGElement, unknown>("[data-node]").each(function () {
          select(this).classed("d3-lod-compact", !showMeta);
        });
        // Viewport culling: at 10k cards the raster cost of the whole SVG is
        // what caps pan and zoom, so only cards intersecting the viewport are
        // painted. The transform preview then moves a small layer around; the
        // offscreen cards come back when the viewport reaches them.
        const rect = svg.getBoundingClientRect();
        const [vx0, vy0] = event.transform.invert([0, 0]);
        const [vx1, vy1] = event.transform.invert([rect.width, rect.height]);
        const margin = 160 / event.transform.k;
        const visible = new Set<string>();
        boxesRef.current.forEach((box, id) => {
          if (
            box.x + box.w >= vx0 - margin &&
            box.x <= vx1 + margin &&
            box.y + box.h >= vy0 - margin &&
            box.y <= vy1 + margin
          ) {
            visible.add(id);
          }
        });
        select(world).selectAll<SVGGElement, ServiceMapNode>("[data-node]").each(function (node) {
          this.style.display = visible.has(node.id) ? "" : "none";
        });
        select(world).selectAll<SVGGElement, ServiceMapEdge>("[data-edge]").each(function (edge) {
          this.style.display = visible.has(edge.client) && visible.has(edge.server) ? "" : "none";
        });
        drawHybridRef.current?.();
      });
    zoomRef.current = behaviour;
    const selection = select(svg);
    selection.call(behaviour).on("dblclick.zoom", null);

    // Delegated hover: the pointer may cross a dashed gap or a lane corner,
    // so resolve the edge from the event target instead of per-group enter.
    const onMove = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const group = target?.closest?.("[data-edge]");
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (group) {
        tipNodeRef.current = null;
        host.style.cursor = "";
        const datum = select(group).datum() as ServiceMapEdge;
        setEdgeTip({
          x: event.clientX - rect.left + 12,
          y: event.clientY - rect.top + 12,
          lines: [
            `${datum.client} → ${datum.server}`,
            `${datum.protocol} · ${datum.connections} conn · ${(datum.tx_bytes ?? 0) + (datum.rx_bytes ?? 0)} B`,
            datum.rtt_us ? `rtt ${datum.rtt_us} µs · ${datum.rtt_samples ?? 0} samples` : "rtt —",
          ],
        });
        return;
      }
      // Hybrid maps have no card DOM: identify the card under the pointer so it
      // still has a hover label and a clickable cursor.
      const node = hybridRef.current ? pickRef.current(event.clientX, event.clientY) : null;
      if (node) {
        if (tipNodeRef.current !== node.id) {
          tipNodeRef.current = node.id;
          setEdgeTip({
            x: event.clientX - rect.left + 12,
            y: event.clientY - rect.top + 12,
            lines: [labelText(node), metaText(node), node.id],
          });
        }
        host.style.cursor = "pointer";
        return;
      }
      tipNodeRef.current = null;
      host.style.cursor = "";
      setEdgeTip(null);
    };
    svg.addEventListener("mousemove", onMove);
    // Wheel zoom is previewed as a compositor-only transform and committed
    // once the gesture settles. Re-transform of thousands of SVG cards every
    // wheel tick is what capped zoom at ~30 FPS; the preview keeps it at the
    // display rate and re-renders sharply a frame after the last tick.
    selection.on("wheel.zoom", null);
    let preview = 1;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const commit = () => {
      if (preview === 1) return;
      select(svg).call(behaviour.scaleBy, preview);
      svg.classList.remove("d3-previewing");
      if (stageRef.current) {
        stageRef.current.style.transform = "";
        stageRef.current.style.transformOrigin = "";
      }
      preview = 1;
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0015);
      preview = Math.min(3, Math.max(0.08, preview * factor));
      const stage = stageRef.current;
      const rect = svg.getBoundingClientRect();
      if (stage) {
        stage.style.transformOrigin = `${event.clientX - rect.left}px ${event.clientY - rect.top}px`;
        stage.classList.add("d3-previewing");
        stage.style.transform = `scale(${preview})`;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(commit, 160);
    };
    const host = hostRef.current;
    host?.addEventListener("wheel", onWheel, { passive: false });

    let drag: { x: number; y: number; dx: number; dy: number; k: number; moved: boolean } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      if (preview !== 1) commit();
      drag = { x: event.clientX, y: event.clientY, dx: 0, dy: 0, k: transformRef.current.k, moved: false };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag) return;
      drag.dx = event.clientX - drag.x;
      drag.dy = event.clientY - drag.y;
      if (!drag.moved) {
        if (Math.hypot(drag.dx, drag.dy) < 4) return;
        drag.moved = true;
        stageRef.current?.classList.add("d3-panning");
      }
      if (stageRef.current) stageRef.current.style.transform = `translate(${drag.dx}px, ${drag.dy}px)`;
    };
    const onPointerUp = () => {
      if (!drag) return;
      const gesture = drag;
      drag = null;
      if (!gesture.moved) return;
      stageRef.current?.classList.remove("d3-panning");
      if (stageRef.current) stageRef.current.style.transform = "";
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      select(svg).call(behaviour.translateBy, gesture.dx, gesture.dy);
    };
    host?.addEventListener("pointerdown", onPointerDown);
    host?.addEventListener("pointermove", onPointerMove);
    host?.addEventListener("pointerup", onPointerUp);
    host?.addEventListener("pointercancel", onPointerUp);
    return () => {
      selection.on(".zoom", null);
      svg.removeEventListener("mousemove", onMove);
      host?.removeEventListener("wheel", onWheel);
      host?.removeEventListener("pointerdown", onPointerDown);
      host?.removeEventListener("pointermove", onPointerMove);
      host?.removeEventListener("pointerup", onPointerUp);
      host?.removeEventListener("pointercancel", onPointerUp);
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Resize observer.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = new ResizeObserver(() => {
      const rect = host.getBoundingClientRect();
      sizeRef.current = { width: rect.width, height: rect.height };
    });
    observer.observe(host);
    const rect = host.getBoundingClientRect();
    sizeRef.current = { width: rect.width, height: rect.height };
    return () => observer.disconnect();
  }, []);

  // Structure + metrics render (d3 join keeps the DOM stable across data updates).
  useEffect(() => {
    const svg = svgRef.current;
    const world = worldRef.current;
    if (!svg || !world) return;
    const structure = JSON.stringify({
      nodes: shown.nodes.map((node) => [node.id, node.kind, labelText(node), metaText(node)]),
      edges: shown.edges.map((edge) => [edge.client, edge.server, edge.protocol]),
    });
    const structural = structure !== structureRef.current;
    structureRef.current = structure;
    boxesRef.current = boxes;

    const root = select(world);

    // Edges under nodes.
    const edgeSelection = root
      .selectAll<SVGGElement, ServiceMapEdge>("g[data-edge]")
      .data(shown.edges, (edge) => `${edge.client}\u0001${edge.server}\u0001${edge.protocol ?? ""}`);
    edgeSelection.exit().remove();
    const edgeEnter = edgeSelection
      .enter()
      .append("g")
      .attr("data-edge", "")
      .attr("data-client", (edge) => edge.client)
      .attr("data-server", (edge) => edge.server);
    edgeEnter.append("path").attr("class", "d3-edge-line");
    const mergedEdges = edgeEnter.merge(edgeSelection);

    mergedEdges.each(function (edge) {
      const from = boxes.get(edge.client);
      const to = boxes.get(edge.server);
      const group = select(this);
      if (!from || !to) {
        group.style("display", "none");
        return;
      }
      group.style("display", null);
      group
        .select<SVGPathElement>("path")
        .attr("d", edgePath(from, to, lanes.get(edge) ?? 0))
        .attr("stroke-width", edgeWidth(edge))
        .attr("stroke-dasharray", edge.retransmits && edge.retransmits > 0 ? "5 4" : null);
    });

    // Nodes.
    const nodeSelection = root
      .selectAll<SVGGElement, ServiceMapNode>("g[data-node]")
      .data(shown.nodes, (node) => node.id);
    nodeSelection.exit().remove();
    const nodeEnter = nodeSelection
      .enter()
      .append("g")
      .attr("data-node", "")
      .attr("data-id", (node) => node.id);
    nodeEnter.append("rect").attr("class", "d3-card");
    nodeEnter.append("rect").attr("class", "d3-card-accent");
    nodeEnter.append("path").attr("class", "d3-icon");
    nodeEnter.append("text").attr("class", "d3-title");
    nodeEnter.append("text").attr("class", "d3-meta");
    nodeEnter.append("circle").attr("class", "d3-health");
    nodeEnter.append("text").attr("class", "d3-health-label");
    nodeEnter.append("rect").attr("class", "d3-select-ring");
    nodeEnter.append("rect").attr("class", "d3-kb-ring");
    // Full name for the native tooltip: the card label is middle-truncated, so
    // the title has to carry the string the label cannot.
    nodeEnter.append("title");
    const merged = nodeEnter.merge(nodeSelection);

    merged.each(function (node) {
      const box = boxes.get(node.id);
      const group = select(this);
      if (!box) {
        group.style("display", "none");
        return;
      }
      group.style("display", null).attr("transform", `translate(${box.x},${box.y})`);
      const kind = node.kind && node.kind in KIND_FILL ? node.kind : "workload";
      group.attr("data-kind", kind);
      group.select<SVGTitleElement>("title").text(`${labelText(node)}\n${metaText(node)}`);
      const health = healthOf(node);
      group
        .select<SVGRectElement>(".d3-card")
        .attr("width", box.w)
        .attr("height", box.h)
        .attr("rx", 10)
        .attr("fill", KIND_FILL[kind])
        .attr("stroke", KIND_STROKE[kind]);
      group
        .select<SVGRectElement>(".d3-card-accent")
        .attr("x", 0)
        .attr("y", 12)
        .attr("width", 3)
        .attr("height", box.h - 24)
        .attr("rx", 1.5)
        .attr("fill", KIND_ACCENT[kind]);
      group.select<SVGPathElement>(".d3-icon").attr("d", iconPath(kind)).attr("transform", "translate(18,22)").attr("fill", "none").attr("stroke", KIND_ACCENT[kind]);
      group
        .select<SVGTextElement>(".d3-title")
        .attr("x", 38)
        .attr("y", 26)
        .text(middleTruncate(labelText(node), 26));
      group
        .select<SVGTextElement>(".d3-meta")
        .attr("x", 38)
        .attr("y", 44)
        .text(middleTruncate(metaText(node), 30));
      group
        .select<SVGCircleElement>(".d3-health")
        .attr("cx", box.w - 18)
        .attr("cy", 22)
        .attr("r", 4)
        .attr("fill", HEALTH_COLOR[health]);
      group
        .select<SVGTextElement>(".d3-health-label")
        .attr("x", box.w - 18)
        .attr("y", 46)
        .attr("text-anchor", "middle")
        .attr("fill", HEALTH_COLOR[health])
        .text(health === "external" ? "ext" : health === "healthy" ? "ok" : health === "degraded" ? "deg" : "?");
      group
        .select<SVGRectElement>(".d3-select-ring")
        .attr("x", -3)
        .attr("y", -3)
        .attr("width", box.w + 6)
        .attr("height", box.h + 6)
        .attr("rx", 13)
        .attr("fill", "none")
        .attr("stroke", "var(--ring)")
        .attr("stroke-width", 1.5)
        .attr("opacity", selected === node.id ? 1 : 0);
      group
        .select<SVGRectElement>(".d3-kb-ring")
        .attr("x", -6)
        .attr("y", -6)
        .attr("width", box.w + 12)
        .attr("height", box.h + 12)
        .attr("rx", 16)
        .attr("fill", "none")
        .attr("stroke", "var(--foreground)")
        .attr("stroke-width", 2)
        .attr("stroke-dasharray", "5 3")
        .attr("opacity", kbFocusRef.current === node.id ? 1 : 0);
    });

    // Fit once per structure change, then keep the viewport.
    if (structural) {
      fittedRef.current = false;
      window.setTimeout(() => {
        fit();
        fittedRef.current = true;
        syncExposed();
      }, 30);
    } else {
      syncExposed();
    }

    // Hybrid maps paint into the canvas; keeping 10k invisible SVG groups
    // would still cost a style recalc on every pointermove.
    if (shown.nodes.length > 1500) select(world).selectAll("*").remove();

    function edgeWidth(edge: ServiceMapEdge): number {
      const connections = edge.connections ?? 0;
      return Math.min(3.2, 0.8 + Math.log2(1 + connections) * 0.32);
    }
  }, [shown, boxes, selected]);

  // Keyboard focus ring (SVG mode); the canvas draws its own copy.
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    select(world)
      .selectAll<SVGRectElement, unknown>("rect.d3-kb-ring")
      .attr("opacity", function () {
        const id = (this.parentNode as Element | null)?.getAttribute("data-id");
        return id === kbFocus ? 1 : 0;
      });
  }, [kbFocus]);

  // Hover + spotlight + selection highlight (cheap attribute pass).
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    const root = select(world);
    const focusId = hoverRef.current ?? selected ?? null;
    const incident = new Set<string>();
    if (focusId) {
      for (const edge of edges) {
        if (edge.client === focusId) incident.add(edge.server);
        if (edge.server === focusId) incident.add(edge.client);
      }
    }
    root.selectAll<SVGGElement, ServiceMapNode>("g[data-node]").attr("opacity", (node) => {
      if (focusId && node.id !== focusId && !incident.has(node.id)) return 0.26;
      if (highlightKind && node.kind !== highlightKind && node.id !== focusId) return 0.2;
      return 1;
    });
    root.selectAll<SVGGElement, ServiceMapEdge>("g[data-edge]").attr("opacity", (edge) => {
      if (focusId && edge.client !== focusId && edge.server !== focusId) return 0.1;
      if (highlightKind) {
        const kinds = new Map(nodes.map((node) => [node.id, node.kind]));
        if (kinds.get(edge.client) !== highlightKind && kinds.get(edge.server) !== highlightKind) return 0.08;
      }
      return 1;
    });
  }, [edges, nodes, selected, highlightKind]);

  // Search / selection centring.
  useEffect(() => {
    if (!center) return;
    if (center.nonce === lastCenterRef.current) return;
    const box = boxesRef.current.get(center.id);
    if (!box) return;
    lastCenterRef.current = center.nonce;
    centreOn(box);
  }, [center]);

  // Click handling.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const root = select(svg);
    root.on("click", (event) => {
      if (suppressClickRef.current) return;
      const target = event.target as Element;
      if (target.closest("g[data-node]")) return;
      if (hybridRef.current) {
        // The canvas paints the cards; nothing in the SVG carries the datum.
        const hit = pickRef.current(event.clientX, event.clientY);
        onSelect?.(hit?.id ?? null);
        return;
      }
      setKeyboardFocus(null);
      onSelect?.(null);
    });
    root.selectAll<SVGGElement, ServiceMapNode>("g[data-node]").on("click", (event, node) => {
      if (suppressClickRef.current) return;
      event.stopPropagation();
      onSelect?.(node.id);
    });
    root.on("mouseover", (event) => {
      const target = (event.target as Element).closest("g[data-node]");
      if (!target) return;
      hoverRef.current = target.getAttribute("data-id");
      refreshHover();
    });
    root.on("mouseout", (event) => {
      const related = (event.relatedTarget as Element | null)?.closest?.("g[data-node]");
      if (related) return;
      hoverRef.current = null;
      refreshHover();
    });
    function refreshHover() {
      const focusId = hoverRef.current ?? selected ?? null;
      const incident = new Set<string>();
      if (focusId) {
        for (const edge of edges) {
          if (edge.client === focusId) incident.add(edge.server);
          if (edge.server === focusId) incident.add(edge.client);
        }
      }
      selectionHighlight(focusId, incident);
    }
    function selectionHighlight(focusId: string | null, incident: Set<string>) {
      const world = worldRef.current;
      if (!world) return;
      const inner = select(world);
      inner.selectAll<SVGGElement, ServiceMapNode>("g[data-node]").attr("opacity", (node) => {
        if (focusId && node.id !== focusId && !incident.has(node.id)) return 0.26;
        if (highlightKind && node.kind !== highlightKind && node.id !== focusId) return 0.2;
        return 1;
      });
      inner.selectAll<SVGGElement, ServiceMapEdge>("g[data-edge]").attr("opacity", (edge) => {
        if (focusId && edge.client !== focusId && edge.server !== focusId) return 0.12;
        return 1;
      });
    }
    return () => {
      root.on(".", null);
    };
  }, [edges, nodes, onSelect, selected, highlightKind]);

  function fit() {
    const svg = svgRef.current;
    const world = worldRef.current;
    const behaviour = zoomRef.current;
    if (!svg || !world || !behaviour || boxes.size === 0) return;
    const rect = svg.getBoundingClientRect();
    const width = Math.max(320, rect.width);
    const height = Math.max(240, rect.height - Math.min(insetBottom, rect.height * 0.5));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of boxes.values()) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.w);
      maxY = Math.max(maxY, box.y + box.h);
    }
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const scale = Math.min((width - PAD * 2) / spanX, (height - PAD * 2) / spanY, 1.35);
    // Below ~0.72 card text is unreadable, so a wide layered graph opens at a
    // readable scale showing its left edge and lets the reader pan, instead of
    // shrinking everything into a thumbnail.
    const k = Math.max(0.72, Math.min(scale, 1.35));
    const tx = scale < 0.72 ? PAD : (width - k * (minX + maxX)) / 2;
    const ty = scale < 0.72 ? Math.max(PAD, (height - k * (minY + maxY)) / 2) : (height - k * (minY + maxY)) / 2;
    select(svg).call(behaviour.transform, zoomIdentity.translate(tx, ty).scale(k));
  }

  function centreOn(box: Box) {
    const svg = svgRef.current;
    const behaviour = zoomRef.current;
    if (!svg || !behaviour) return;
    const rect = svg.getBoundingClientRect();
    const k = transformRef.current.k;
    const world = transformRef.current.invert([rect.width / 2, (rect.height - insetBottom) / 2]);
    const dx = box.x + box.w / 2 - world[0];
    const dy = box.y + box.h / 2 - world[1];
    select(svg).call(behaviour.transform, transformRef.current.translate(dx * k, dy * k));
  }

  /** Pan just enough to put a keyboard-focused card back inside the viewport. */
  function reveal(box: Box) {
    const svg = svgRef.current;
    const behaviour = zoomRef.current;
    if (!svg || !behaviour) return;
    const rect = svg.getBoundingClientRect();
    const t = transformRef.current;
    const margin = 28;
    const bottom = rect.height - Math.min(insetBottom, rect.height * 0.5);
    const x0 = t.applyX(box.x);
    const x1 = t.applyX(box.x + box.w);
    const y0 = t.applyY(box.y);
    const y1 = t.applyY(box.y + box.h);
    let dx = 0;
    let dy = 0;
    if (x0 < margin) dx = margin - x0;
    else if (x1 > rect.width - margin) dx = rect.width - margin - x1;
    if (y0 < margin) dy = margin - y0;
    else if (y1 > bottom - margin) dy = bottom - margin - y1;
    if (dx !== 0 || dy !== 0) select(svg).call(behaviour.translateBy, dx, dy);
  }

  /**
   * Roving arrow-key focus. There is one tab stop for the whole map; arrows
   * choose the nearest card in that direction and Enter opens it, which keeps
   * the 10k-card canvas reachable without 10k DOM nodes.
   */
  function moveKeyboardFocus(direction: "left" | "right" | "up" | "down") {
    const entries = [...boxesRef.current.entries()];
    if (entries.length === 0) return;
    const currentId = kbFocusRef.current ?? selected ?? null;
    const current = currentId ? boxesRef.current.get(currentId) : undefined;
    const [dx, dy] =
      direction === "left" ? [-1, 0] : direction === "right" ? [1, 0] : direction === "up" ? [0, -1] : [0, 1];
    let bestId: string | null = null;
    let bestScore = Infinity;
    if (!current) {
      const svg = svgRef.current;
      const rect = svg?.getBoundingClientRect();
      const centre = rect ? transformRef.current.invert([rect.width / 2, (rect.height - insetBottom) / 2]) : [0, 0];
      for (const [id, box] of entries) {
        const score = Math.hypot(box.x + box.w / 2 - centre[0], box.y + box.h / 2 - centre[1]);
        if (score < bestScore) {
          bestScore = score;
          bestId = id;
        }
      }
    } else {
      const cx = current.x + current.w / 2;
      const cy = current.y + current.h / 2;
      for (const [id, box] of entries) {
        if (id === currentId) continue;
        const ox = box.x + box.w / 2 - cx;
        const oy = box.y + box.h / 2 - cy;
        const along = ox * dx + oy * dy;
        if (along < 8) continue;
        const across = Math.abs(ox * dy - oy * dx);
        const score = along + across * 2.2;
        if (score < bestScore) {
          bestScore = score;
          bestId = id;
        }
      }
    }
    if (!bestId) return;
    setKeyboardFocus(bestId);
    const box = boxesRef.current.get(bestId);
    if (box) reveal(box);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      moveKeyboardFocus(event.key.slice(5).toLowerCase() as "left" | "right" | "up" | "down");
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && kbFocusRef.current) {
      event.preventDefault();
      onSelect?.(kbFocusRef.current);
      return;
    }
    if (event.key === "Escape" && (kbFocusRef.current || selected)) {
      event.preventDefault();
      setKeyboardFocus(null);
      onSelect?.(null);
    }
  }

  function syncExposed() {
    const svg = svgRef.current;
    const width = svg?.getBoundingClientRect().width ?? 0;
    const exposed: Exposed = {
      nodes: shown.nodes.map((node) => {
        const box = boxes.get(node.id) ?? { x: 0, y: 0, w: 0, h: 0 };
        return { id: node.id, box, screen: screenOf(node.id) ?? [0, 0] };
      }),
      edges: shown.edges.map((edge) => ({ client: edge.client, server: edge.server, width: 1 })),
      screenOf: (id) => screenOf(id),
      zoom: () => transformRef.current.k,
      transform: () => ({
        x: transformRef.current.x,
        y: transformRef.current.y,
        k: transformRef.current.k,
      }),
      keyboardFocused: () => kbFocusRef.current,
      fitted: fittedRef.current,
    };
    function screenOf(id: string): [number, number] | null {
      const box = boxes.get(id);
      if (!box) return null;
      const point = transformRef.current.apply([box.x + box.w / 2, box.y + box.h / 2]);
      return [point[0], Math.min(point[1], width * 100)];
    }
    window.__d3Map = exposed;
  }

  // Canvas hybrid for very large graphs: the SVG keeps interaction, but 10k
  // cards rasterise too slowly, so cards and edges are painted into one canvas
  // culled to the viewport. Small maps keep the DOM cards.
  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const hybrid = shown.nodes.length > 1500;
    host.classList.toggle("d3-hybrid", hybrid);
    canvas.style.display = hybrid ? "block" : "none";
    if (!hybrid) {
      drawHybridRef.current = null;
      return;
    }
    const draw = () => {
      const rect = host.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        canvas.style.width = width + "px";
        canvas.style.height = height + "px";
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const css = getComputedStyle(host);
      const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
      const card = token("--card", "#111827");
      const border = token("--border", "#334155");
      const fg = token("--foreground", "#e5e7eb");
      const muted = token("--muted-foreground", "#94a3b8");
      const chart1 = token("--chart-1", "#f59e0b");
      const chart2 = token("--chart-2", "#38bdf8");
      const chart5 = token("--chart-5", "#a78bfa");
      const ring = token("--ring", "#f59e0b");
      const t = transformRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const screen = new Map<string, { x: number; y: number; w: number; h: number }>();
      boxesRef.current.forEach((box, id) => {
        const r = { x: t.applyX(box.x), y: t.applyY(box.y), w: box.w * t.k, h: box.h * t.k };
        if (r.x + r.w >= -40 && r.x <= width + 40 && r.y + r.h >= -40 && r.y <= height + 40) screen.set(id, r);
      });
      ctx.lineWidth = 1;
      ctx.strokeStyle = border;
      ctx.globalAlpha = 0.55;
      for (const edge of shown.edges) {
        const a = screen.get(edge.client);
        const b = screen.get(edge.server);
        if (!a || !b) continue;
        const ax = a.x + a.w;
        const ay = a.y + a.h / 2;
        const bx = b.x;
        const by = b.y + b.h / 2;
        const mid = ax + (bx - ax) / 2;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.bezierCurveTo(mid, ay, mid, by, bx, by);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      const radius = Math.min(8, 4 + t.k * 4);
      const showTitle = t.k > 0.5;
      const showMeta = t.k > 0.75;
      for (const node of shown.nodes) {
        const r = screen.get(node.id);
        if (!r) continue;
        ctx.fillStyle = card;
        ctx.strokeStyle = selected === node.id ? ring : border;
        ctx.lineWidth = selected === node.id ? 1.6 : 1;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, radius);
        ctx.fill();
        ctx.stroke();
        if (kbFocus === node.id) {
          ctx.save();
          ctx.strokeStyle = fg;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.roundRect(r.x - 3, r.y - 3, r.w + 6, r.h + 6, radius + 3);
          ctx.stroke();
          ctx.restore();
        }
        ctx.fillStyle = node.kind === "external" ? chart5 : node.kind === "service" ? chart2 : chart1;
        ctx.beginPath();
        ctx.roundRect(r.x + 1, r.y + 5, 3, Math.max(0, r.h - 10), 2);
        ctx.fill();
        if (showTitle) {
          const size = Math.max(9, Math.min(13, 12 * t.k));
          const budget = Math.max(6, Math.floor((r.w - 26) / (size * 0.62)));
          ctx.fillStyle = fg;
          ctx.font = "600 " + size + "px ui-sans-serif, system-ui";
          ctx.textBaseline = "top";
          ctx.save();
          ctx.beginPath();
          ctx.rect(r.x + 9, r.y, r.w - 18, r.h);
          ctx.clip();
          ctx.fillText(middleTruncate(labelText(node), budget), r.x + 12, r.y + 8);
          ctx.restore();
        }
        if (showMeta) {
          const size = Math.max(8, Math.min(11, 10 * t.k));
          const budget = Math.max(6, Math.floor((r.w - 26) / (size * 0.62)));
          ctx.fillStyle = muted;
          ctx.font = size + "px ui-monospace, monospace";
          ctx.save();
          ctx.beginPath();
          ctx.rect(r.x + 9, r.y, r.w - 18, r.h);
          ctx.clip();
          ctx.fillText(middleTruncate(metaText(node), budget), r.x + 12, r.y + 26);
          ctx.restore();
        }
      }
    };
    drawHybridRef.current = draw;
    draw();
    return () => {
      drawHybridRef.current = null;
    };
  }, [shown, boxes, selected, kbFocus]);

  // Keep the exposed handle fresh after zoom changes.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onZoom = () => syncExposed();
    select(svg).on("zoom.expose", onZoom);
    return () => {
      select(svg).on("zoom.expose", null);
    };
  });

  const kbNode = kbFocus ? shown.nodes.find((node) => node.id === kbFocus) ?? null : null;
  const kbStatus = kbNode
    ? `${labelText(kbNode)}. ${metaText(kbNode)}.${selected === kbNode.id ? " Details panel open." : " Press Enter to open."}`
    : "";

  return (
    <div
      ref={hostRef}
      className="relative h-full w-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
      data-testid={props.testId ?? "map-graph"}
      tabIndex={0}
      role="application"
      aria-label="Service map"
      aria-describedby="map-keyboard-help"
      onKeyDown={onKeyDown}
    >
      <span id="map-keyboard-help" className="sr-only">
        Use arrow keys to move between cards, Enter to open the details panel, Escape to close it.
      </span>
      <span className="sr-only" role="status" aria-live="polite">
        {kbStatus}
      </span>
      <div ref={stageRef} className="absolute inset-0">
      <canvas ref={canvasRef} data-testid="map-hybrid-canvas" className="d3-hybrid-canvas pointer-events-none absolute inset-0" />
      <svg ref={svgRef} className="h-full w-full select-none" aria-hidden="true">
        <defs>
          <pattern id="d3-grid" width="32" height="32" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="1" fill="var(--border)" />
          </pattern>
          <marker id="d3-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="var(--muted-foreground)" />
          </marker>
        </defs>
        <rect width="100%" height="100%" fill="url(#d3-grid)" opacity="0.5" />
        <g ref={worldRef} />
      </svg>
      </div>
      {edgeTip ? (
        <div
          data-testid="map-edge-tip"
          className="pointer-events-none absolute z-20 rounded-md border border-border bg-popover px-2 py-1 font-mono text-[10px] leading-4 text-popover-foreground shadow-lg"
          style={{ left: edgeTip.x, top: edgeTip.y }}
        >
          {edgeTip.lines.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Keep both ends of a long name: a deployment hash or a workload suffix is the
 * part that tells two cards apart, and end-truncation throws exactly that away.
 */
function middleTruncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  const keep = max - 1;
  const tail = Math.max(3, Math.floor(keep * 0.45));
  const head = keep - tail;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function iconPath(kind: string): string {
  if (kind === "external") {
    return "M0,6 a6,6 0 1,0 12,0 a6,6 0 1,0 -12,0 M0,6 h12 M6,0 c-2.4,3.4 -2.4,8.6 0,12 M6,0 c2.4,3.4 2.4,8.6 0,12";
  }
  if (kind === "service") {
    return "M6,0 L12,6 L6,12 L0,6 Z M6,4 L8,6 L6,8 L4,6 Z";
  }
  return "M2,1 h8 a1,1 0 0 1 1,1 v8 a1,1 0 0 1 -1,1 h-8 a1,1 0 0 1 -1,-1 v-8 a1,1 0 0 1 1,-1 Z M3,4 h6 M3,7 h4";
}

