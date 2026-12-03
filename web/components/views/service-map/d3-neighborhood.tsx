"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { select, zoom as d3Zoom, zoomIdentity, type ZoomTransform } from "d3";

import type { CanonicalTopology, TopologyEdge, TopologyNode } from "@/lib/topology/types";
import { projectNeighbor } from "@/lib/topology/projections";

type Density = "full" | "compact" | "narrow";

type Layout = { width: number; header: number; row: number; pad: number; gap: number; columnGap: number; edgePad: number };

/**
 * The pane this renders into is the resizable map sheet, so it is measured
 * rather than assumed: ~600 px is the common fresh-profile width at 1440, but
 * a stored split can leave it near 450 px. Three readable columns need about
 * 586 px at the 0.9 k floor, two need only ~420 px.
 */
const LAYOUTS: Record<Density, Layout> = {
  full: { width: 240, header: 32, row: 22, pad: 8, gap: 16, columnGap: 64, edgePad: 26 },
  compact: { width: 178, header: 28, row: 19, pad: 7, gap: 12, columnGap: 26, edgePad: 16 },
  narrow: { width: 196, header: 28, row: 20, pad: 7, gap: 12, columnGap: 28, edgePad: 16 },
};

function densityFor(width: number): Density {
  if (width <= 0) return "compact";
  if (width >= 815) return "full";
  if (width >= 560) return "compact";
  return "narrow";
}

type Row = { key: string; label: string; nodeId: string; inKey: string; outKey: string };
type Card = {
  key: string;
  title: string;
  meta: string;
  rows: Row[];
  side: "callers" | "self" | "callees";
  originalId: string;
  node: TopologyNode;
  x: number;
  y: number;
  h: number;
};

function heightOf(rows: Row[], layout: Layout): number {
  return layout.header + rows.length * layout.row + layout.pad * 2;
}

function ancestor(topology: CanonicalTopology, nodeId: string | undefined, type: string): TopologyNode | null {
  let current = nodeId ? topology.nodes.get(nodeId) ?? null : null;
  while (current) {
    if (current.type === type) return current;
    current = current.parentId ? topology.nodes.get(current.parentId) ?? null : null;
  }
  return null;
}

/** The node a hop belongs on: climb pods and containers to their owner. */
function cardRoot(topology: CanonicalTopology, node: TopologyNode): TopologyNode {
  let current = node;
  while (current.type === "pod" || current.type === "container") {
    const parent = current.parentId ? topology.nodes.get(current.parentId) : undefined;
    if (!parent) break;
    current = parent;
  }
  return current;
}

function containerRows(topology: CanonicalTopology, pod: TopologyNode, side: "in" | "out"): Row[] {
  const rows: Row[] = [];
  for (const childId of topology.childrenByParent.get(pod.id) ?? []) {
    const child = topology.nodes.get(childId);
    if (child?.type !== "container") continue;
    rows.push({ key: `${pod.id}::${child.id}`, label: child.name, nodeId: child.id, inKey: `${pod.id}::${child.id}:in`, outKey: `${pod.id}::${child.id}:out` });
  }
  rows.sort((a, b) => a.label.localeCompare(b.label));
  return rows;
}

export type D3NeighborhoodProps = {
  topology: CanonicalTopology;
  focusId: string;
  windowSec: number;
  onSelect?: (id: string) => void;
  onPreferredWidth?: (width: number) => void;
};

export function D3Neighborhood({ topology, focusId, windowSec, onSelect, onPreferredWidth }: D3NeighborhoodProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const worldRef = useRef<SVGGElement | null>(null);
  const zoomRef = useRef<ReturnType<typeof d3Zoom<SVGSVGElement, unknown>> | null>(null);
  const transformRef = useRef<ZoomTransform>(zoomIdentity);
  const fittedRef = useRef(false);

  const [callersOpen, setCallersOpen] = useState(true);
  const [calleesOpen, setCalleesOpen] = useState(true);
  const [hostWidth, setHostWidth] = useState(0);
  const [narrowSide, setNarrowSide] = useState<"callers" | "callees">("callees");

  const density = densityFor(hostWidth);
  const layout = LAYOUTS[density];
  const show = useMemo(
    () =>
      density === "narrow"
        ? { callers: narrowSide === "callers", callees: narrowSide === "callees" }
        : { callers: callersOpen, callees: calleesOpen },
    [density, narrowSide, callersOpen, calleesOpen],
  );

  const view = useMemo(
    () => buildCards(topology, focusId, show, layout),
    [topology, focusId, show, layout],
  );

  // The sheet split is resizable, so pick a density from the actual width.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setHostWidth(Math.round(host.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // Zoom and pan.
  useEffect(() => {
    const svg = svgRef.current;
    const world = worldRef.current;
    if (!svg || !world) return;
    const behaviour = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.3, 2.2])
      .on("zoom", (event) => {
        transformRef.current = event.transform;
        select(world).attr("transform", event.transform.toString());
      });
    zoomRef.current = behaviour;
    const selection = select(svg);
    selection.call(behaviour).on("dblclick.zoom", null);
    return () => {
      selection.on(".zoom", null);
    };
  }, []);

  // Render cards and edges; fit whenever the projection changes.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const fitted = () => fit();
    fitted();
    fittedRef.current = true;

    if (onPreferredWidth) onPreferredWidth(Math.min(view.width + 40, 640));
    window.__d3Neighborhood = {
      nodes: view.cards.map((card) => ({ id: card.key, card: card.originalId, ports: card.rows.map((row) => row.key) })),
      skipped: view.skipped,
      rowIds: view.rowIds,
      density,
      width: view.width,
      edges: view.links.map((link) => ({
        from: link.client,
        to: link.server,
        sourcePort: link.sourcePort,
        targetPort: link.targetPort,
      })),
    };
  }, [view, onPreferredWidth, density]);

  // Interactions. The cards are rendered by React, so they carry no d3
  // `__data__` binding: read the identity back from the attributes instead.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const root = select(svg);
    root.selectAll<SVGGElement, unknown>("g[data-card]").on("click", function (event) {
      event.stopPropagation();
      const id = this.getAttribute("data-id");
      if (id) onSelect?.(id);
    });
    root.selectAll<SVGGElement, unknown>("g[data-row]").on("click", function (event) {
      event.stopPropagation();
      const port = this.getAttribute("data-port") ?? "";
      const node = topology.nodes.get(port.slice(port.lastIndexOf("::") + 2));
      // A row belongs to a container or pod; the map selects workloads, so
      // walking up to the owning card keeps the sheet on a node it can show.
      if (node) onSelect?.(cardRoot(topology, node).originalId);
    });
    root.on("mouseover", (event) => {
      const card = (event.target as Element).closest?.("g[data-card]") as SVGGElement | null;
      if (!card) return;
      const key = card.getAttribute("data-card-key") ?? "";
      root
        .selectAll<SVGGElement, unknown>("g[data-card]")
        .attr("opacity", (_, index, groups) =>
          groups[index].getAttribute("data-card-key") === key ? 1 : 0.55,
        );
    });
    root.on("mouseout", (event) => {
      if ((event.relatedTarget as Element | null)?.closest?.("g[data-card]")) return;
      root.selectAll("g[data-card]").attr("opacity", 1);
    });
  });

  function zoomBy(factor: number) {
    const svg = svgRef.current;
    const behaviour = zoomRef.current;
    if (svg && behaviour) select(svg).call(behaviour.scaleBy, factor);
  }

  function fit() {
    const svg = svgRef.current;
    const behaviour = zoomRef.current;
    if (!svg || !behaviour || view.width === 0) return;
    const rect = svg.getBoundingClientRect();
    const width = Math.max(240, rect.width);
    const pad = view.layout.edgePad;
    // Fit the width only; the pane is short and cards must stay legible, so
    // vertical overflow is panned rather than shrunk into unreadable slivers.
    const k = Math.min((width - pad * 2) / view.width, 1.2);
    // Below ~0.9 the container rows are unreadable, so the default view is
    // "readable and pannable" rather than "everything squeezed into 470 px".
    // The narrow and compact layouts never need to go below this at their
    // breakpoints; full 3-column layouts may pan on very narrow hosts.
    const scale = k < 0.9 ? 0.9 : k;
    // Centre the whole layout so both side columns are reachable; below the
    // fit threshold the map is wider than the pane and is panned.
    const tx = (width - scale * view.width) / 2;
    const ty = pad;
    select(svg).call(behaviour.transform, zoomIdentity.translate(tx, ty).scale(scale));
  }

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col" data-testid="map-neighborhood" data-density={density}>
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
        {density === "narrow" ? (
          <>
            <button
              type="button"
              aria-pressed={narrowSide === "callers"}
              data-testid="nb-side-callers"
              className={`rounded px-1.5 py-0.5 hover:text-foreground ${narrowSide === "callers" ? "text-foreground" : ""}`}
              onClick={() => setNarrowSide("callers")}
            >
              ← callers
            </button>
            <span className="text-muted-foreground/70">self · {windowSec}s</span>
            <button
              type="button"
              aria-pressed={narrowSide === "callees"}
              data-testid="nb-side-callees"
              className={`rounded px-1.5 py-0.5 hover:text-foreground ${narrowSide === "callees" ? "text-foreground" : ""}`}
              onClick={() => setNarrowSide("callees")}
            >
              callees →
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              aria-pressed={callersOpen}
              data-testid="nb-callers-toggle"
              className="rounded px-1 hover:text-foreground"
              onClick={() => setCallersOpen((open) => !open)}
            >
              callers {callersOpen ? "−" : "+"}
            </button>
            <span>self · {windowSec}s</span>
            <button
              type="button"
              aria-pressed={calleesOpen}
              data-testid="nb-callees-toggle"
              className="rounded px-1 hover:text-foreground"
              onClick={() => setCalleesOpen((open) => !open)}
            >
              callees {calleesOpen ? "−" : "+"}
            </button>
          </>
        )}
      </div>
      <div ref={hostRef} className="relative min-h-0 flex-1" data-testid="map-neighborhood-graph">
        <div className="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-md border border-border/60 bg-background/80 p-0.5 backdrop-blur">
          <button type="button" aria-label="Zoom out" className="h-6 w-6 rounded text-xs text-muted-foreground hover:text-foreground" onClick={() => zoomBy(0.8)}>
            -
          </button>
          <button type="button" aria-label="Zoom in" className="h-6 w-6 rounded text-xs text-muted-foreground hover:text-foreground" onClick={() => zoomBy(1.25)}>
            +
          </button>
          <button type="button" aria-label="Fit neighbourhood" className="h-6 rounded px-1.5 text-[10px] text-muted-foreground hover:text-foreground" onClick={fit}>
            fit
          </button>
        </div>
        <svg ref={svgRef} className="h-full w-full select-none" role="img" aria-label="neighbourhood">
          <g ref={worldRef}>
            <NeighborhoodContent view={view} />
          </g>
        </svg>
      </div>
    </div>
  );
}

type View = ReturnType<typeof buildCards>;

function NeighborhoodContent({ view }: { view: View }) {
  const layout = view.layout;
  const wide = layout.width >= 220;
  const titleFont = wide ? 12 : 11;
  const rowFont = wide ? 10.5 : 10;
  // Character budget derived from the card width so compact columns do not
  // clip mid-glyph; middle truncation keeps the distinguishing suffix.
  const titleMax = Math.max(10, Math.floor((layout.width - 30) / (titleFont * 0.58)));
  const rowMax = Math.max(10, Math.floor((layout.width - 34) / (rowFont * 0.58)));
  return (
    <>
      {view.links.map((link) => {
        const from = view.portPoint(link.sourcePort);
        const to = view.portPoint(link.targetPort);
        if (!from || !to) return null;
        const dx = Math.max(36, Math.abs(to[0] - from[0]) * 0.5);
        return (
          <g key={`${link.sourcePort}=>${link.targetPort}`} data-nedge="" data-client={link.client} data-server={link.server} data-source-port={link.sourcePort} data-target-port={link.targetPort} data-source-container={link.clientContainer} data-target-container={link.serverContainer} opacity={link.unresolved ? 0.55 : 1}>
            <path
              d={`M${from[0]},${from[1]} C${from[0] + dx},${from[1]} ${to[0] - dx},${to[1]} ${to[0]},${to[1]}`}
              fill="none"
              stroke={link.unresolved ? "var(--faint)" : "var(--border)"}
              strokeWidth={Math.min(2.6, 0.9 + Math.log2(1 + (link.connections ?? 0)) * 0.25)}
              strokeDasharray={link.unresolved ? "4 3" : undefined}
              markerEnd="url(#nb-arrow)"
            />
          </g>
        );
      })}
      {view.arcs.map((arc) => {
        const bow = 42;
        const midX = arc.outward > 0 ? Math.max(arc.from.x, arc.to.x) + bow : Math.min(arc.from.x, arc.to.x) - bow;
        const d = `M${arc.from.x},${arc.from.y} C${midX},${arc.from.y} ${midX},${arc.to.y} ${arc.to.x},${arc.to.y}`;
        return (
          <g
            key={`arc-${arc.key}`}
            data-arc=""
            data-from={arc.client}
            data-to={arc.server}
            opacity={arc.unresolved ? 0.5 : 0.9}
          >
            <path
              d={d}
              fill="none"
              stroke="var(--faint)"
              strokeWidth={Math.min(2.2, 0.8 + Math.log2(1 + arc.connections) * 0.3)}
              strokeDasharray={arc.unresolved ? "4 3" : undefined}
              markerEnd="url(#nb-arrow)"
            />
          </g>
        );
      })}
      {view.cards.map((card) => (
        <g key={card.key} data-card="" data-card-key={card.key} data-card-kind={card.side} data-id={card.originalId} transform={`translate(${card.x},${card.y})`}>
          <title>{card.meta ? `${card.title} — ${card.meta}` : card.title}</title>
          <rect width={layout.width} height={card.h} rx={10} fill="var(--card)" stroke={card.side === "self" ? "var(--ring)" : "var(--border)"} />
          <rect x={0} y={10} width={3} height={card.h - 20} rx={1.5} fill={card.side === "self" ? "var(--chart-1)" : card.side === "callers" ? "var(--chart-2)" : "var(--chart-3)"} />
          <text x={12} y={21} fill="var(--foreground)" fontSize={titleFont} fontWeight={600}>
            {middleTruncate(card.title, titleMax)}
          </text>
          <text x={12} y={21} fill="transparent" fontSize={1}>
            {card.meta}
          </text>
          {card.rows.map((row, index) => {
            const y = layout.header + layout.pad + index * layout.row;
            return (
              <g key={row.key} data-row="" data-port={row.key} data-container={row.label}>
                <title>{row.label}</title>
                <rect x={8} y={y - 10} width={layout.width - 16} height={layout.row - 3} rx={4} fill="transparent" />
                <text x={16} y={y + 5} fill="var(--muted-foreground)" fontSize={rowFont}>
                  {middleTruncate(row.label, rowMax)}
                </text>
                <circle cx={0} cy={y} r={3.2} fill="var(--muted-foreground)" stroke="var(--card)" strokeWidth={1} />
                <circle cx={layout.width} cy={y} r={3.2} fill="var(--muted-foreground)" stroke="var(--card)" strokeWidth={1} />
              </g>
            );
          })}
        </g>
      ))}
      <defs>
        <marker id="nb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="var(--border)" />
        </marker>
      </defs>
    </>
  );
}

function buildCards(
  topology: CanonicalTopology,
  focusId: string,
  show: { callers: boolean; callees: boolean } = { callers: true, callees: true },
  layout: Layout = LAYOUTS.full,
) {
  const focus =
    topology.nodes.get(focusId) ??
    [...topology.nodes.values()].find((node) => node.originalId === focusId) ??
    null;
  const cards: Card[] = [];
  const ports = new Map<string, [number, number]>();

  if (!focus) {
    return { cards, links: [], arcs: [], width: 0, height: 0, portPoint: () => null, selfX: 0, layout };
  }

  const pods = [...(topology.childrenByParent.get(focus.id) ?? [])]
    .map((id) => topology.nodes.get(id))
    .filter((node): node is TopologyNode => node?.type === "pod");
  const selfCards: Array<{ node: TopologyNode; rows: Row[] }> =
    pods.length > 0
      ? pods.map((pod) => ({ node: pod, rows: containerRows(topology, pod, "out") }))
      : [{ node: focus, rows: containerRows(topology, focus, "out") }];
  // Endpoints the agent could not tie to a pod resolve to a container whose
  // parent is the workload itself. They still belong to this workload's card,
  // so give them a row and a pair of ports.
  if (selfCards.length > 0) {
    const known = new Set(selfCards.flatMap((card) => card.rows.map((row) => row.nodeId)));
    for (const childId of topology.childrenByParent.get(focus.id) ?? []) {
      const child = topology.nodes.get(childId);
      if (child?.type !== "container" || known.has(child.id)) continue;
      const target = selfCards[0];
      target.rows.push({
        key: `${focus.id}::${child.id}`,
        label: child.name,
        nodeId: child.id,
        inKey: `${focus.id}::${child.id}:in`,
        outKey: `${focus.id}::${child.id}:out`,
      });
    }
  }

  // Resolve neighbours by the wire identity as well: the same workload can
  // arrive as a service node when its pods are outside the window, and the
  // projection then has no pods to anchor on.
  const selfOriginal = new Set<string>();
  const selfIds = new Set<string>([focus.id]);
  const queue = [focus.id];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const node = topology.nodes.get(id);
    if (!node) continue;
    selfOriginal.add(node.originalId);
    for (const childId of topology.childrenByParent.get(id) ?? []) {
      if (!selfIds.has(childId)) {
        selfIds.add(childId);
        queue.push(childId);
      }
    }
  }
  // A container's `originalId` is just the container name ("app"), so the
  // workload-identity fallback must not apply to pods or containers: doing so
  // would read every container called "app" as part of the focus.
  const insideOf = (node: TopologyNode): boolean => {
    if (selfIds.has(node.id)) return true;
    if (node.type === "pod" || node.type === "container") return false;
    return selfOriginal.has(node.originalId);
  };

  const callers: TopologyNode[] = [];
  const callees: TopologyNode[] = [];
  const incident: TopologyEdge[] = [];
  for (const edge of topology.edges.values()) {
    const source = topology.nodes.get(edge.sourceId);
    const target = topology.nodes.get(edge.targetId);
    if (!source || !target) continue;
    const sourceInside = insideOf(source);
    const targetInside = insideOf(target);
    if (sourceInside && targetInside) continue;
    if (sourceInside) {
      callees.push(target);
      incident.push(edge);
    } else if (targetInside) {
      callers.push(source);
      incident.push(edge);
    }
  }
  const left = show.callers ? buildColumn(topology, callers, "callers", layout) : [];
  const center = selfCards.map(({ node, rows }) => makeCard(node, rows, "self", focus, layout));
  const right = show.callees ? buildColumn(topology, callees, "callees", layout) : [];

  const maxCenter = center.reduce((sum, card) => sum + card.h, 0) + (center.length - 1) * layout.gap;
  const maxLeft = left.reduce((sum, card) => sum + card.h, 0) + (left.length - 1) * layout.gap;
  const maxRight = right.reduce((sum, card) => sum + card.h, 0) + (right.length - 1) * layout.gap;
  const tallest = Math.max(maxCenter, maxLeft, maxRight, 80);
  const height = tallest;

  const centreColumnX = left.length > 0 ? layout.width + layout.columnGap : 0;
  const rightColumnX = centreColumnX + layout.width + layout.columnGap;
  const centreTop = (tallest - maxCenter) / 2;
  const topLeft = (tallest - maxLeft) / 2;
  const topRight = (tallest - maxRight) / 2;

  cards.push(...left.map((card, index) => ({ ...card, x: 0, y: topLeft + offsetY(left, index, layout) })));
  cards.push(...center.map((card, index) => ({ ...card, x: centreColumnX, y: centreTop + offsetY(center, index, layout) })));
  cards.push(...right.map((card, index) => ({ ...card, x: rightColumnX, y: topRight + offsetY(right, index, layout) })));

  for (const card of cards) {
    for (const row of card.rows) {
      const y = card.y + layout.header + layout.pad + card.rows.indexOf(row) * layout.row;
      ports.set(row.inKey, [card.x, y]);
      ports.set(row.outKey, [card.x + layout.width, y]);
    }
    const headerY = card.y + 18;
    ports.set(`${card.key}:cardIn`, [card.x, headerY]);
    ports.set(`${card.key}:cardOut`, [card.x + layout.width, headerY]);
  }

  const cardByOriginal = new Map(cards.map((card) => [card.originalId, card]));
  const rowFor = new Map(cards.flatMap((card) => card.rows.map((row) => [row.nodeId, { card, row }] as const)));
  const cardForNode = (nodeId: string): Card | null => {
    let node = topology.nodes.get(nodeId) ?? null;
    while (node) {
      const card = cardByOriginal.get(node.originalId);
      if (card) return card;
      node = node.parentId ? topology.nodes.get(node.parentId) ?? null : null;
    }
    return null;
  };

  const links: Link[] = [];
  const skipped: Array<[string, string]> = [];
  for (const edge of incident) {
    const from = rowFor.get(edge.sourceId);
    const to = rowFor.get(edge.targetId);
    const fromCard = from?.card ?? cardForNode(edge.sourceId);
    const toCard = to?.card ?? cardForNode(edge.targetId);
    if (!fromCard || !toCard) {
      skipped.push([edge.sourceId, edge.targetId]);
      continue;
    }
    const sourcePort = from?.row.outKey ?? `${fromCard.key}:cardOut`;
    const targetPort = to?.row.inKey ?? `${toCard.key}:cardIn`;
    if (!ports.has(sourcePort) || !ports.has(targetPort)) {
      skipped.push([edge.sourceId, edge.targetId]);
      continue;
    }
    links.push({
      client: fromCard.originalId,
      server: toCard.originalId,
      clientContainer: from?.row.label ?? edge.metadata?.clientContainer,
      serverContainer: to?.row.label ?? edge.metadata?.serverContainer,
      sourcePort,
      targetPort,
      unresolved: Boolean(edge.metadata?.unresolved || !from || !to),
      connections: edge.metrics?.connections ?? 0,
    });
  }

  // Peer-to-peer traffic inside one column is common (a caller calling a
  // sibling caller, two callees talking to each other). Hop curves would run
  // through the column, so those pairs are drawn as arcs in the gutter.
  const cardPaths = new Map<string, Card>();
  for (const card of cards) {
    cardPaths.set(card.key, card);
  }
  const peerAccum = new Map<string, { a: Card; b: Card; connections: number; unresolved: boolean }>();
  for (const edge of topology.edges.values()) {
    const a = cardForNode(edge.sourceId);
    const b = cardForNode(edge.targetId);
    if (!a || !b || a.key === b.key) continue;
    if (a.x !== b.x) continue;
    if (a.side === "self") continue;
    const [first, second] = a.y <= b.y ? [a, b] : [b, a];
    const key = `${first.key}~>${second.key}`;
    const entry = peerAccum.get(key) ?? { a: first, b: second, connections: 0, unresolved: false };
    entry.connections += edge.metrics?.connections ?? 0;
    entry.unresolved = entry.unresolved || Boolean(edge.metadata?.unresolved);
    peerAccum.set(key, entry);
  }
  const arcs = [...peerAccum.values()]
    .sort((left, right) => right.connections - left.connections)
    .slice(0, 12)
    .map((entry) => ({
      key: `${entry.a.key}~>${entry.b.key}`,
      from: { x: entry.a.side === "callers" ? entry.a.x + layout.width : entry.a.x, y: entry.a.y + entry.a.h / 2 },
      to: { x: entry.b.side === "callers" ? entry.b.x + layout.width : entry.b.x, y: entry.b.y + entry.b.h / 2 },
      outward: entry.a.side === "callers" ? 1 : -1,
      connections: entry.connections,
      unresolved: entry.unresolved,
      client: entry.a.originalId,
      server: entry.b.originalId,
    }));

  const width = rightColumnX + layout.width;
  return {
    cards,
    links,
    arcs,
    width,
    height,
    skipped,
    rowIds: cards.flatMap((card) => card.rows.map((row) => row.nodeId)),
    portPoint: (key: string) => ports.get(key) ?? null,
    cardByOriginal,
    selfX: centreColumnX,
    layout,
  };
}

type Link = {
  client: string;
  server: string;
  clientContainer?: string;
  serverContainer?: string;
  sourcePort: string;
  targetPort: string;
  unresolved: boolean;
  connections: number;
};

function neighbourOf(topology: CanonicalTopology, node: TopologyNode, direction: "incoming" | "outgoing"): TopologyNode[] {
  const incident = direction === "incoming" ? topology.incomingByNode.get(node.id) : topology.outgoingByNode.get(node.id);
  const out: TopologyNode[] = [];
  for (const edgeId of incident ?? []) {
    const edge = topology.edges.get(edgeId);
    if (!edge) continue;
    const otherId = direction === "incoming" ? edge.sourceId : edge.targetId;
    const other = topology.nodes.get(otherId);
    if (other) out.push(other);
  }
  return out;
}

function buildColumn(
  topology: CanonicalTopology,
  nodes: TopologyNode[],
  side: "callers" | "callees",
  layout: Layout,
): Card[] {
  const byCard = new Map<string, { node: TopologyNode; rows: Row[] }>();
  for (const node of nodes) {
    if (node.type === "unknown") continue;
    // Hops are reported against the most specific endpoint (a container, or a
    // pod when one exists). The column still shows the workload/service card,
    // so lift the endpoint to its first non-pod, non-container ancestor.
    const root = cardRoot(topology, node);
    const key = root.id;
    const entry = byCard.get(key) ?? { node: root, rows: [] };
    if (node.type === "container" && !entry.rows.some((row) => row.nodeId === node.id)) {
      entry.rows.push({ key: `${root.id}::${node.id}`, label: node.name, nodeId: node.id, inKey: `${root.id}::${node.id}:in`, outKey: `${root.id}::${node.id}:out` });
    }
    byCard.set(key, entry);
  }
  return [...byCard.values()].map(({ node, rows }) => makeCard(node, rows, side, node, layout));
}

function makeCard(
  node: TopologyNode,
  rows: Row[],
  side: "callers" | "self" | "callees",
  focus: TopologyNode,
  layout: Layout,
): Card {
  const title =
    side === "self" && node.type === "pod"
      ? node.name
      : node.name || node.originalId;
  const meta = node.type === "pod" ? "pod" : node.type;
  return {
    key: `${side}:${node.id}`,
    title,
    meta,
    rows,
    side,
    originalId: side === "self" ? focus.originalId : node.originalId,
    node,
    x: 0,
    y: 0,
    h: heightOf(rows, layout),
  };
}

function offsetY(cards: Card[], index: number, layout: Layout): number {
  let offset = 0;
  for (let i = 0; i < index; i += 1) offset += cards[i].h + layout.gap;
  return offset;
}

/** Preserve the suffix: pod hashes and container names live at the end. */
function middleTruncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  const keep = max - 1;
  const tail = Math.max(3, Math.floor(keep * 0.45));
  const head = keep - tail;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

declare global {
  interface Window {
    __d3Neighborhood?: {
      nodes: Array<{ id: string; card: string; ports: string[] }>;
      skipped?: Array<[string, string]>;
      rowIds?: string[];
      density?: Density;
      width?: number;
      edges: Array<{ from: string; to: string; sourcePort: string; targetPort: string }>;
    };
  }
}

