"use client";

/**
 * AntV G6 service graph.
 *
 * The hand-rolled SVG map is replaced here: G6 owns the rendering, pan/zoom,
 * hit-testing, edge curves and arrow heads. Nodes are cards with one port per
 * container row, and every edge names the port it leaves and enters, so a hop
 * always runs container → container instead of falling back to the card border.
 */

import { useEffect, useRef } from "react";
import { Graph } from "@antv/g6";
import type { NodePortStyleProps } from "@antv/g6";
import type { ServiceMapEdge, ServiceMapNode } from "@/lib/types";

export type G6MapProps = {
  nodes: ServiceMapNode[];
  edges: ServiceMapEdge[];
  selected?: string | null;
  focus?: boolean;
  onSelect?: (id: string) => void;
  onFocusChange?: (focus: boolean) => void;
  insetBottom?: number;
  highlightKind?: string | null;
  center?: { id: string; nonce: number } | null;
  testId?: string;
};

/** Test/automation handle; `graph` tracks the live instance after remounts. */
type MapHandle = {
  nodes: unknown[];
  edges: unknown[];
  fitted: boolean;
  screenOf(id: string): number[];
  readonly graph: Graph | null;
};

export const CARD = { width: 232, header: 44, row: 26, pad: 12 };
const PORT = { r: 3.5 };
const HEADER_PORT_Y = CARD.header / 2;

export const KIND_FILL: Record<string, string> = {
  workload: "#1f2937",
  service: "#1e2a44",
  external: "#2a2438",
};

export const KIND_STROKE: Record<string, string> = {
  workload: "#3b4a63",
  service: "#3d4f78",
  external: "#55406b",
};

export type CardData = {
  title: string;
  meta: string;
  rows: string[];
};

export function cardData(node: ServiceMapNode, edges: ServiceMapEdge[]): CardData {
  const rows = new Set<string>(node.containers ?? []);
  for (const edge of edges) {
    if (edge.client === node.id && edge.client_container) rows.add(edge.client_container);
    if (edge.server === node.id && edge.server_container) rows.add(edge.server_container);
  }
  const pods = node.ready != null ? `${node.ready}/${node.pods ?? node.ready}` : "";
  const meta = [node.kind, pods, node.runtime].filter(Boolean).join(" · ");
  return { title: node.service ?? node.id.split("/").pop() ?? node.id, meta, rows: [...rows] };
}

export function cardHeight(rows: CardData["rows"]): number {
  return CARD.header + (rows.length > 0 ? rows.length * CARD.row + CARD.pad : 4);
}

function rowY(index: number, height: number): number {
  return CARD.header + index * CARD.row + CARD.row / 2;
}

export function portsFor(rows: string[], height: number): NodePortStyleProps[] {
  const ports: NodePortStyleProps[] = [
    { key: "in:card", placement: [0, HEADER_PORT_Y / height] },
    { key: "out:card", placement: [1, HEADER_PORT_Y / height] },
  ];
  rows.forEach((name, index) => {
    const y = rowY(index, height);
    const style = { r: PORT.r, fill: "#94a3b8", stroke: "#0f172a", lineWidth: 1 };
    ports.push({ key: `in:${name}`, placement: [0, y / height], ...style });
    ports.push({ key: `out:${name}`, placement: [1, y / height], ...style });
  });
  return ports;
}

export function G6ServiceMap({
  nodes,
  edges,
  selected = null,
  focus = false,
  onSelect,
  onFocusChange,
  insetBottom = 0,
  highlightKind = null,
  center = null,
  testId = "service-map",
}: G6MapProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const graph = useRef<Graph | null>(null);
  const fit = useRef<(() => Promise<void>) | null>(null);
  const lastStructure = useRef<string | null>(null);
  const exposedRef = useRef<MapHandle | null>(null);
  const pendingMetric = useRef<{
    nodes: Array<{ id: string; style: { labelText?: string; opacity?: number } }>;
    edges: Array<{ id: string; style: { stroke?: string; lineWidth?: number; opacity?: number } }>;
  } | null>(null);
  const raf = useRef<number | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const instance = new Graph({
      container: host.current,
      padding: 24,
      animation: false,
      behaviors: ["drag-canvas", "click-select"],
      node: {
        type: "rect",
        style: {
          radius: 8,
          port: true,
          lineWidth: 1,
          labelFill: "#e5e7eb",
          labelFontSize: 11,
          labelLineHeight: 15,
          labelPlacement: "center",
          labelTextAlign: "left",
          labelOffsetX: -CARD.width / 2 + 12,
        },
      },
      edge: {
        type: "cubic",
        style: {
          stroke: "#64748b",
          lineWidth: 1.1,
          endArrow: true,
          endArrowType: "triangle",
        },
      },
    });
    graph.current = instance;
    // Publish the automation handle together with the instance: from here the
    // graph getter already points at the live graph, so automation that saw a
    // `fitted` flag from a previous mount cannot read a null graph.
    const handle = {
      nodes: [] as unknown[],
      edges: [] as unknown[],
      fitted: false,
      screenOf: (id: string) => {
        const current = graph.current;
        if (!current) return [0, 0];
        return current.getViewportByCanvas(current.getElementPosition(id));
      },
    } as unknown as MapHandle;
    Object.defineProperty(handle, "graph", {
      enumerable: true,
      get: () => graph.current,
    });
    exposedRef.current = handle;
    (window as unknown as { __g6Map?: unknown }).__g6Map = handle;
    // A fresh G6 instance starts empty; forget the previous structure so the
    // first data effect after (re)mount takes the full `setData` path.
    lastStructure.current = null;
    pendingMetric.current = null;
    void instance.render();
    instance.on("node:click", (event: unknown) => {
      const id = (event as { target?: { id?: string } }).target?.id;
      if (id) onSelect?.(id);
    });
    instance.on("canvas:click", () => onFocusChange?.(false));

    // Wheel zoom is previewed as a CSS transform of the canvas and committed to
    // G6 once the gesture settles. Re-rendering every node on each wheel event
    // cost 14–36 FPS at 1–3k cards (docs/service-map-refactor/benchmarks.md);
    // scaling the already painted canvas keeps the gesture at display refresh
    // rate, and the single commit re-renders sharp.
    const canvas = host.current.querySelector("canvas");
    let preview = 1;
    let origin: [number, number] = [0, 0];
    let timer: number | undefined;
    const commit = () => {
      const ratio = preview;
      const centre = origin;
      preview = 1;
      if (canvas) {
        canvas.style.transform = "";
        canvas.style.transformOrigin = "";
      }
      if (ratio === 1) return;
      void graph.current?.zoomBy(ratio, false, centre);
    };
    const onWheel = (event: WheelEvent) => {
      const current = graph.current;
      if (!current || !canvas) return;
      event.preventDefault();
      const rect = host.current!.getBoundingClientRect();
      origin = [event.clientX - rect.left, event.clientY - rect.top];
      const factor = Math.exp(-event.deltaY * 0.0015);
      const next = Math.min(4, Math.max(0.05, preview * factor));
      preview = next;
      canvas.style.transformOrigin = `${origin[0]}px ${origin[1]}px`;
      canvas.style.transform = `scale(${next})`;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(commit, 160);
    };
    host.current.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      if (timer) window.clearTimeout(timer);
      host.current?.removeEventListener("wheel", onWheel);
      instance.destroy();
      graph.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const instance = graph.current;
    if (!instance || !center) return;
    void instance.focusElement(center.id, false);
  }, [center]);

  useEffect(() => {
    const instance = graph.current;
    if (!instance) return;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const lens = focus && selected ? selected : null;
    const visibleEdges = lens
      ? edges.filter((edge) => edge.client === lens || edge.server === lens)
      : edges;
    const visibleNodes = lens
      ? nodes.filter(
          (node) =>
            node.id === lens ||
            visibleEdges.some((edge) => edge.client === node.id || edge.server === node.id),
        )
      : nodes;

    // Column placement by kind: workloads, ClusterIP services, then external
    // peers. G6 renders at these coordinates; there is no force layout here.
    const prepared = visibleNodes.map((node) => {
      const data = cardData(node, edges);
      return { node, data, height: cardHeight(data.rows) };
    });
    // Layout: one column per kind, wrapped every six cards into the next
    // column. A single tall column made a 25-node cluster a 4 000 px strip that
    // had to be shrunk to illegibility before the sheet had even opened.
    const ROWS_PER_COLUMN = 6;
    const span = Math.max(150, Math.max(...prepared.map((item) => item.height)) + 24);
    const byKind = new Map<string, typeof prepared>();
    for (const item of prepared) {
      const key = item.node.kind ?? "workload";
      const list = byKind.get(key) ?? [];
      list.push(item);
      byKind.set(key, list);
    }
    const position = new Map<string, { x: number; y: number }>();
    let blockOffset = 0;
    for (const key of ["workload", "service", "external"]) {
      const list = byKind.get(key);
      if (!list) continue;
      list.forEach((item, index) => {
        const block = Math.floor(index / ROWS_PER_COLUMN);
        position.set(item.node.id, {
          x: (blockOffset + block) * (CARD.width + 140),
          y: (index % ROWS_PER_COLUMN) * span,
        });
      });
      blockOffset += Math.ceil(list.length / ROWS_PER_COLUMN);
    }

    const gNodes = prepared.map(({ node, data, height }) => {
      const dim = highlightKind != null && node.kind !== highlightKind;
      const at = position.get(node.id) ?? { x: 0, y: 0 };
      return {
        id: node.id,
        style: {
          x: at.x,
          y: at.y,
          size: [CARD.width, height] as [number, number],
          fill: KIND_FILL[node.kind ?? "workload"] ?? KIND_FILL.workload,
          stroke: node.id === selected ? "#f59e0b" : KIND_STROKE[node.kind ?? "workload"],
          lineWidth: node.id === selected ? 2 : 1,
          opacity: dim ? 0.35 : 1,
          ports: portsFor(data.rows, height),
          labelText: [data.title, data.meta, ...data.rows].join("\n"),
        },
        data: { card: data },
      };
    });

    const gEdges = visibleEdges
      .filter((edge) => byId.has(edge.client) && byId.has(edge.server))
      .map((edge, index) => {
        const clientRows = cardData(byId.get(edge.client)!, edges).rows;
        const serverRows = cardData(byId.get(edge.server)!, edges).rows;
        const sourcePort = `out:${edge.client_container && clientRows.includes(edge.client_container) ? edge.client_container : "card"}`;
        const targetPort = `in:${edge.server_container && serverRows.includes(edge.server_container) ? edge.server_container : "card"}`;
        const dim =
          highlightKind != null &&
          byId.get(edge.client)?.kind !== highlightKind &&
          byId.get(edge.server)?.kind !== highlightKind;
        return {
          id: `e${index}`,
          source: edge.client,
          target: edge.server,
          sourcePort,
          targetPort,
          style: {
            stroke: (edge.retransmits ?? 0) > 0 ? "#f97316" : "#64748b",
            lineWidth: 1 + Math.min(3, Math.log2(1 + edge.connections) * 0.4),
            opacity: dim ? 0.15 : 0.9,
            endArrow: true,
          },
          data: { edge },
        };
      });

    // A metrics-only tick must not rebuild the graph: `setData` plus the fit
    // below resets the viewport and re-runs layout, so a 1 s refresh would make
    // the map unreadable. Compare the structural shape (identity, ports, rows,
    // lens) and, when it matches, push just the changing styles once per frame.
    const exposed = (() => {
      const existing = exposedRef.current;
      if (existing) {
        existing.nodes = gNodes;
        existing.edges = gEdges;
        return existing;
      }
      const handle = {
        nodes: gNodes,
        edges: gEdges,
        fitted: false,
        screenOf: (id: string) => {
          const current = graph.current;
          if (!current) return [0, 0];
          return current.getViewportByCanvas(current.getElementPosition(id));
        },
      } as unknown as MapHandle;
      Object.defineProperty(handle, "graph", {
        enumerable: true,
        get: () => graph.current,
      });
      exposedRef.current = handle;
      (window as unknown as { __g6Map?: unknown }).__g6Map = handle;
      return handle;
    })();
    const structure = JSON.stringify({
      nodes: gNodes.map((node) => [
        node.id,
        node.style.size,
        (node.style.ports ?? []).map((port) => port.key),
      ]),
      edges: gEdges.map((edge) => [edge.id, edge.source, edge.target, edge.sourcePort, edge.targetPort]),
      lens: lens ?? "",
      selected,
      highlightKind,
    });
    if (lastStructure.current === structure) {
      pendingMetric.current = { nodes: gNodes, edges: gEdges };
      if (raf.current === null) {
        raf.current = window.requestAnimationFrame(() => {
          raf.current = null;
          const batch = pendingMetric.current;
          pendingMetric.current = null;
          if (!batch) return;
          instance.updateNodeData(
            batch.nodes.map((node) => ({
              id: node.id,
              style: { labelText: node.style.labelText, opacity: node.style.opacity },
            })) as never,
          );
          instance.updateEdgeData(
            batch.edges.map((edge) => ({
              id: edge.id,
              style: {
                stroke: edge.style.stroke,
                lineWidth: edge.style.lineWidth,
                opacity: edge.style.opacity,
              },
            })) as never,
          );
          void instance.draw();
        });
      }
      return;
    }
    lastStructure.current = structure;
    exposed.fitted = false;
    instance.setData({ nodes: gNodes, edges: gEdges });
    const runFit = async () => {
      const el = host.current;
      if (!el) return;
      const width = el.clientWidth;
      // Fit against the whole canvas: the sheet is an overlay, and squeezing the
      // graph into the strip above it makes every card unreadably small.
      const height = Math.max(200, el.clientHeight - 24);
      const pad = 28;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const node of gNodes) {
        const [w, h] = node.style.size as [number, number];
        minX = Math.min(minX, node.style.x - w / 2);
        maxX = Math.max(maxX, node.style.x + w / 2);
        minY = Math.min(minY, node.style.y - h / 2);
        maxY = Math.max(maxY, node.style.y + h / 2);
      }
      if (!Number.isFinite(minX)) return;
      const spanX = Math.max(1, maxX - minX);
      const spanY = Math.max(1, maxY - minY);
      const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY, 1.4);
      await instance.zoomTo(scale);
      // Centre what we just scaled by asking the graph where the middle landed;
      // interpolating from getPosition() mixes canvas and viewport coordinates.
      const centre = instance.getViewportByCanvas([(minX + maxX) / 2, (minY + maxY) / 2]) as number[];
      await instance.translateBy([width / 2 - centre[0], height / 2 - centre[1]]);
      exposed.fitted = true;
    };
    fit.current = runFit;
    void (async () => {
      // The sheet slides and the canvas resizes during the animation, and G6's
      // own fitView can keep a stale zoom when that happens. Fit the card boxes
      // ourselves once the canvas has settled.
      await new Promise((resolve) => window.setTimeout(resolve, 140));
      await runFit();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, edges, selected, focus, highlightKind, insetBottom]);

  return (
    <div className="relative h-full w-full">
      <div
        ref={host}
        data-testid={testId}
        className="h-full w-full"
        style={{ minHeight: 320 }}
      />
      <div className="pointer-events-none absolute right-3 top-3 flex items-center gap-1">
        <button
          type="button"
          aria-label="Zoom in"
          className="pointer-events-auto grid h-8 w-8 place-items-center rounded-md border bg-card/90 text-sm hover:bg-accent"
          onClick={() => void graph.current?.zoomBy(1.25, false)}
        >
          +
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          className="pointer-events-auto grid h-8 w-8 place-items-center rounded-md border bg-card/90 text-sm hover:bg-accent"
          onClick={() => void graph.current?.zoomBy(0.8, false)}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Fit map"
          className="pointer-events-auto h-8 rounded-md border bg-card/90 px-2 text-xs hover:bg-accent"
          onClick={() => {
            void fit.current?.();
          }}
        >
          fit
        </button>
      </div>
    </div>
  );
}
