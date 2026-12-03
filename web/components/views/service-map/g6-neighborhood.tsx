"use client";

/**
 * AntV G6 neighbourhood.
 *
 * The old drawing was a hand-rolled SVG with a parallel anchor map, which made
 * every geometry change a chance for a line to end somewhere a card was not
 * drawn. Here every card row is a G6 port and every hop names its source and
 * target port, so a curve can only start and end on a container row. Peer arcs
 * bow outside their column and draw above the cards.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import { Graph, type NodePortStyleProps } from "@antv/g6";
import type { ServiceInstance, ServiceMapEdge, ServiceMapNode } from "@/lib/types";
import { CARD, cardData, cardHeight, KIND_FILL, KIND_STROKE, portsFor } from "./g6-map";

export interface G6NeighborhoodProps {
  node: ServiceMapNode;
  nodes: Map<string, ServiceMapNode>;
  edges: ServiceMapEdge[];
  windowSec: number;
  onSelect: (id: string) => void;
  onPreferredWidth?: (width: number) => void;
}

type Column = 0 | 1 | 2;

type Card = {
  key: string;
  nodeId: string;
  node: ServiceMapNode;
  title: string;
  meta: string;
  rows: string[];
  height: number;
  column: Column;
  y: number;
};

const COLUMN_GAP = 150;
const ROW_GAP = 28;
const ARC_DEPTH = 44;
const ARC_STEP = 18;

function columnOf(id: string, selfId: string, up: Set<string>, down: Set<string>): Column {
  if (id === selfId) return 1;
  if (up.has(id)) return 0;
  if (down.has(id)) return 2;
  return 1;
}

export function G6Neighborhood({
  node,
  nodes,
  edges,
  windowSec,
  onSelect,
  onPreferredWidth,
}: G6NeighborhoodProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const graph = useRef<Graph | null>(null);

  const { cards, links } = useMemo(() => {
    const inbound = edges.filter((edge) => edge.server === node.id);
    const outbound = edges.filter((edge) => edge.client === node.id);
    const up = new Set(inbound.map((edge) => edge.client));
    const down = new Set(outbound.map((edge) => edge.server));

    const cards: Card[] = [];
    const addCards = (peer: ServiceMapNode, column: Column) => {
      const declared = peer.containers ?? [];
      const traffic = new Set<string>();
      for (const edge of edges) {
        if (edge.client === peer.id && edge.client_container) traffic.add(edge.client_container);
        if (edge.server === peer.id && edge.server_container) traffic.add(edge.server_container);
      }
      const rows = [...new Set([...declared, ...traffic])];
      const instances: ServiceInstance[] = peer.instances ?? [];
      const pods = instances.length > 0 ? instances : [{ uid: "", name: peer.id }];
      pods.forEach((pod, index) => {
        const data = cardData(peer, edges);
        const height = cardHeight(rows);
        cards.push({
          key: `${peer.id}::${pod.uid || index}`,
          nodeId: peer.id,
          node: peer,
          title: pod.name || data.title,
          meta: [peer.kind, peer.ready != null ? `${peer.ready}/${peer.pods ?? 0}` : null, peer.runtime]
            .filter(Boolean)
            .join(" · "),
          rows,
          height,
          column,
          y: 0,
        });
      });
    };

    addCards(node, 1);
    up.forEach((id) => {
      const peer = nodes.get(id);
      if (peer) addCards(peer, 0);
    });
    down.forEach((id) => {
      const peer = nodes.get(id);
      if (peer) addCards(peer, 2);
    });

    // Stack each column and centre it vertically.
    const columnHeight = (column: Column) =>
      cards.filter((card) => card.column === column).reduce((sum, card) => sum + card.height + ROW_GAP, 0);
    const totals = [0, 1, 2].map((column) => columnHeight(column as Column));
    const tallest = Math.max(...totals);
    [0, 1, 2].forEach((column) => {
      let cursor = (tallest - totals[column]) / 2;
      cards
        .filter((card) => card.column === column)
        .forEach((card) => {
          card.y = cursor;
          cursor += card.height + ROW_GAP;
        });
    });

    const firstCard = new Map<string, Card>();
    cards.forEach((card) => {
      if (!firstCard.has(card.nodeId)) firstCard.set(card.nodeId, card);
    });

    type Link = {
      id: string;
      source: string;
      target: string;
      sourcePort: string;
      targetPort: string;
      peerArc: boolean;
      depth: number;
      edge: ServiceMapEdge;
    };
    const links: Link[] = [];
    // A container name that the card does not declare cannot be a port. A card
    // with exactly one row still has a single container, so fall back to it:
    // otherwise a hop whose server container the agent could not name would
    // land on the card border and the line would end above the row.
    const portOf = (card: Card, container: string | undefined, side: "in" | "out") => {
      const name =
        container && card.rows.includes(container)
          ? container
          : card.rows.length === 1
            ? card.rows[0]
            : null;
      return `${side}:${name ?? "card"}`;
    };

    for (const edge of edges) {
      const clientCard = firstCard.get(edge.client);
      const serverCard = firstCard.get(edge.server);
      if (!clientCard || !serverCard) continue;
      const touchesSelf = edge.client === node.id || edge.server === node.id;
      if (!touchesSelf) {
        if (columnOf(edge.client, node.id, up, down) !== columnOf(edge.server, node.id, up, down)) continue;
      }
      links.push({
        id: `${edge.client}->${edge.server}:${edge.protocol}:${links.length}`,
        source: clientCard.key,
        target: serverCard.key,
        sourcePort: portOf(clientCard, edge.client_container, "out"),
        targetPort: portOf(serverCard, edge.server_container, "in"),
        peerArc: !touchesSelf,
        depth: 0,
        edge,
      });
    }
    let arcIndex = 0;
    for (const link of links) {
      if (link.peerArc) link.depth = ARC_DEPTH + arcIndex++ * ARC_STEP;
    }

    return { cards, links };
  }, [node, nodes, edges]);

  useEffect(() => {
    onPreferredWidth?.(3 * CARD.width + 2 * COLUMN_GAP + 96);
  }, [onPreferredWidth]);

  useEffect(() => {
    if (!host.current) return;
    const instance = new Graph({
      container: host.current,
      autoFit: "view",
      padding: 18,
      animation: false,
      behaviors: ["drag-canvas", "zoom-canvas", "click-select"],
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
    void instance.render();
    instance.on("node:click", (event: unknown) => {
      const id = (event as { target?: { id?: string } }).target?.id;
      const card = cards.find((item) => item.key === id);
      if (card) onSelect(card.nodeId);
    });
    return () => {
      instance.destroy();
      graph.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const instance = graph.current;
    if (!instance) return;
    const columnX: Record<Column, number> = {
      0: 0,
      1: CARD.width + COLUMN_GAP,
      2: 2 * (CARD.width + COLUMN_GAP),
    };

    const gNodes = cards.map((card) => ({
      id: card.key,
      style: {
        x: columnX[card.column],
        y: card.y + card.height / 2,
        size: [CARD.width, card.height] as [number, number],
        fill: KIND_FILL[card.node.kind ?? "workload"] ?? KIND_FILL.workload,
        stroke: card.nodeId === node.id ? "#f59e0b" : KIND_STROKE[card.node.kind ?? "workload"],
        lineWidth: card.nodeId === node.id ? 2 : 1,
        ports: portsFor(card.rows, card.height),
        labelText: [card.title, card.meta, ...card.rows].join("\n"),
      },
      data: { card: card.nodeId },
    }));

    const byKey = new Map(cards.map((card) => [card.key, card]));
    const gEdges = links.map((link) => {
      const source = byKey.get(link.source);
      const target = byKey.get(link.target);
      if (!source || !target) return null;
      const style: Record<string, unknown> = {
        stroke: "#64748b",
        lineWidth: 1 + Math.min(2.4, Math.log2(1 + link.edge.connections) * 0.35),
        opacity: 0.9,
        endArrow: true,
        zIndex: 10,
      };
      if (link.peerArc && source.column === 0) {
        style.controlPoints = [
          [columnX[0] - link.depth, source.y + source.height / 2],
          [columnX[0] - link.depth, target.y + target.height / 2],
        ];
      } else if (link.peerArc) {
        style.controlPoints = [
          [columnX[2] + CARD.width + link.depth, source.y + source.height / 2],
          [columnX[2] + CARD.width + link.depth, target.y + target.height / 2],
        ];
      }
      return {
        id: link.id,
        source: link.source,
        target: link.target,
        sourcePort: link.sourcePort,
        targetPort: link.targetPort,
        style,
        data: { edge: link.edge },
      };
    }).filter(Boolean);

    instance.setData({ nodes: gNodes, edges: gEdges as never });
    (window as unknown as { __g6Neighborhood?: unknown }).__g6Neighborhood = {
      nodes: gNodes,
      edges: gEdges,
      graph: instance,
    };
    void (async () => {
      await instance.fitView();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, links]);

  const zoom = useCallback((factor: number) => {
    const instance = graph.current;
    if (!instance) return;
    const current = instance.getZoom();
    void instance.zoomTo(current * factor);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="map-neighborhood">
      <div className="flex items-center justify-between px-1 pb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        <span>callers</span>
        <span>self · {windowSec}s</span>
        <span>callees</span>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={host} className="h-full w-full" data-testid="map-neighborhood-graph" />
        <div className="absolute bottom-1 right-1 flex items-center gap-1">
          <button
            type="button"
            aria-label="Zoom out"
            className="rounded border border-border bg-background/70 px-1.5 text-xs"
            onClick={() => zoom(0.82)}
          >
            −
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            className="rounded border border-border bg-background/70 px-1.5 text-xs"
            onClick={() => zoom(1.22)}
          >
            +
          </button>
          <button
            type="button"
            aria-label="Fit neighbourhood"
            className="rounded border border-border bg-background/70 px-1.5 text-xs"
            onClick={() => void graph.current?.fitView()}
          >
            fit
          </button>
        </div>
      </div>
    </div>
  );
}
