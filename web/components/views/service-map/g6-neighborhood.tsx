"use client";

/**
 * AntV G6 neighbourhood over the canonical topology.
 *
 * Cards are pods; each row is a container, and each row is a G6 port. Hops are
 * `container:<pod>:<name>` nodes in the canonical graph, so a link resolves to
 * the very row it starts from and enters. When the agent knows the workload but
 * not the replica (a ClusterIP hop), the hop lands on the first replica card and
 * is drawn dashed instead of inventing a container.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import { Graph, type NodePortStyleProps } from "@antv/g6";
import { projectNeighbor, type NeighborView } from "@/lib/topology/projections";
import type { CanonicalTopology, TopologyNode } from "@/lib/topology/types";
import { CARD, cardHeight, KIND_FILL, KIND_STROKE, portsFor } from "./g6-map";

export interface G6NeighborhoodProps {
  topology: CanonicalTopology;
  focusId: string;
  windowSec: number;
  onSelect: (id: string) => void;
  onPreferredWidth?: (width: number) => void;
}

type Column = 0 | 1 | 2;

type Card = {
  key: string;
  cardNodeId: string;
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

function containersOf(topology: CanonicalTopology, nodeId: string): string[] {
  const out: string[] = [];
  for (const childId of topology.childrenByParent.get(nodeId) ?? []) {
    const child = topology.nodes.get(childId);
    if (child?.type === "container") out.push(child.name);
  }
  return out;
}

function workloadOriginal(topology: CanonicalTopology, node: TopologyNode): string {
  let current: TopologyNode | undefined = node;
  const seen = new Set<string>();
  while (current && current.type !== "workload" && current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    current = topology.nodes.get(current.parentId);
  }
  return current?.type === "workload" ? current.originalId : node.originalId;
}

function kindOf(node: TopologyNode): string {
  if (node.type === "external_host") return "external";
  if (node.type === "workload" || node.type === "service") return node.type;
  return "workload";
}

export function G6Neighborhood({
  topology,
  focusId,
  windowSec,
  onSelect,
  onPreferredWidth,
}: G6NeighborhoodProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const graph = useRef<Graph | null>(null);

  const view: NeighborView | null = useMemo(
    () => projectNeighbor(topology, focusId),
    [topology, focusId],
  );

  const { cards, links } = useMemo(() => {
    const cards: Card[] = [];
    if (!view) return { cards, links: [] };

    // Self: one card per replica; a workload without reported replicas keeps
    // one workload card so its containers are still visible.
    const selfCards: Card[] = [];
    for (const childId of topology.childrenByParent.get(view.focus.id) ?? []) {
      const pod = topology.nodes.get(childId);
      if (!pod || pod.type !== "pod") continue;
      const rows = containersOf(topology, pod.id);
      const height = cardHeight(rows);
      selfCards.push({
        key: `card:${pod.id}`,
        cardNodeId: workloadOriginal(topology, pod),
        title: pod.name,
        meta: [pod.health, "pod"].filter(Boolean).join(" · "),
        rows,
        height,
        column: 1,
        y: 0,
      });
    }
    if (selfCards.length === 0) {
      const rows = containersOf(topology, view.focus.id);
      selfCards.push({
        key: `card:${view.focus.id}`,
        cardNodeId: view.focus.originalId,
        title: view.focus.name,
        meta: [view.focus.health, "workload"].filter(Boolean).join(" · "),
        rows,
        height: cardHeight(rows),
        column: 1,
        y: 0,
      });
    }
    cards.push(...selfCards);

    const cardsById = new Map<string, Card>(selfCards.map((card) => [card.key, card]));
    const podCards = new Map<string, string>();
    for (const card of selfCards) {
      const canonical = card.key.slice("card:".length);
      podCards.set(canonical, card.key);
    }

    /** Resolve a canonical endpoint to the card that can host its row. */
    const cardFor = (node: TopologyNode): Card | null => {
      // A hop that names the focus workload but no replica belongs on the
      // focus's cards, not on a third workload card beside its pods.
      if (node.type === "workload" && node.id === view.focus.id && selfCards[0]) {
        return selfCards[0];
      }
      if (node.type === "container") {
        const parent = node.parentId ? topology.nodes.get(node.parentId) : undefined;
        if (parent?.type === "pod") {
          const existing = cardsById.get(`card:${parent.id}`);
          if (existing) return existing;
          const rows = [
            ...new Set([...containersOf(topology, parent.id), node.name]),
          ];
          const card: Card = {
            key: `card:${parent.id}`,
            cardNodeId: workloadOriginal(topology, parent),
            title: parent.name,
            meta: [parent.health, "pod"].filter(Boolean).join(" · "),
            rows,
            height: cardHeight(rows),
            column: 2,
            y: 0,
          };
          cards.push(card);
          cardsById.set(card.key, card);
          podCards.set(parent.id, card.key);
          return card;
        }
        // The agent named a container but not its replica: keep the hop on the
        // focus workload's first card when this is the focus, otherwise on a
        // workload card that carries the named rows. The link is drawn dashed.
        if (parent?.type === "workload") {
          const fallback = selfCards[0];
          if (fallback && fallback.cardNodeId === workloadOriginal(topology, parent)) {
            if (!fallback.rows.includes(node.name)) fallback.rows.push(node.name);
            fallback.height = cardHeight(fallback.rows);
            return fallback;
          }
          const key = `card:${parent.id}`;
          const existing = cardsById.get(key);
          if (existing) {
            if (!existing.rows.includes(node.name)) existing.rows.push(node.name);
            existing.height = cardHeight(existing.rows);
            return existing;
          }
          const rows = [...new Set([...containersOf(topology, parent.id), node.name])];
          const card: Card = {
            key,
            cardNodeId: parent.originalId,
            title: parent.name,
            meta: [parent.health, "workload"].filter(Boolean).join(" · "),
            rows,
            height: cardHeight(rows),
            column: 2,
            y: 0,
          };
          cards.push(card);
          cardsById.set(key, card);
          return card;
        }
        return null;
      }
      if (node.type === "unknown") return null;
      const existing = cardsById.get(`card:${node.id}`);
      if (existing) return existing;
      const rows = node.type === "workload" ? containersOf(topology, node.id) : [];
      const card: Card = {
        key: `card:${node.id}`,
        cardNodeId: workloadOriginal(topology, node),
        title: node.name,
        meta: [node.health, kindOf(node)].filter(Boolean).join(" · "),
        rows,
        height: cardHeight(rows),
        column: 2,
        y: 0,
      };
      cards.push(card);
      cardsById.set(card.key, card);
      return card;
    };

    // Callers first (left column), then callees (right column).
    for (const node of view.callers) {
      const card = cardFor(node);
      if (card && !cardsById.has(card.key)) {
        cardsById.set(card.key, card);
      }
      if (card) card.column = 0;
    }
    for (const node of view.callees) {
      const card = cardFor(node);
      if (!card) continue;
      const existing = cardsById.get(card.key);
      if (!existing) {
        cards.push(card);
        cardsById.set(card.key, card);
      }
      const placed = cardsById.get(card.key) ?? card;
      if (placed.column !== 1) placed.column = 2;
    }

    // Stack each column and centre it vertically.
    const columnHeight = (column: Column) =>
      cards
        .filter((card) => card.column === column)
        .reduce((sum, card) => sum + card.height + ROW_GAP, 0);
    const totals = [0, 1, 2].map((column) => columnHeight(column as Column));
    const tallest = Math.max(1, ...totals);
    [0, 1, 2].forEach((column) => {
      let cursor = (tallest - totals[column]) / 2;
      cards
        .filter((card) => card.column === column)
        .forEach((card) => {
          card.y = cursor;
          cursor += card.height + ROW_GAP;
        });
    });

    type Link = {
      id: string;
      source: string;
      target: string;
      sourcePort: string;
      targetPort: string;
      peer: boolean;
      depth: number;
      client: string;
      server: string;
      protocol: string;
      connections: number;
      unresolved: boolean;
    };

    const portOf = (card: Card, container: string | undefined, side: "in" | "out") => {
      const name =
        container && card.rows.includes(container)
          ? container
          : card.rows.length === 1
            ? card.rows[0]
            : null;
      return `${side}:${name ?? "card"}`;
    };

    const links: Link[] = [];
    const ensureRow = (card: Card, name: string | undefined) => {
      if (!name || card.rows.includes(name)) return;
      // A service endpoint hides its accepting pod, so the hop is the only
      // place the container name exists. Keep it as a row rather than falling
      // back to the card port: the user asked for container → container.
      card.rows.push(name);
      card.height = cardHeight(card.rows);
    };
    const addLink = (
      edge: NeighborView["edges"][number],
      peer: boolean,
    ) => {
      const clientNode = topology.nodes.get(edge.sourceId);
      const serverNode = topology.nodes.get(edge.targetId);
      if (!clientNode || !serverNode) return;
      const sourceCard = cardFor(clientNode);
      const targetCard = cardFor(serverNode);
      if (!sourceCard || !targetCard) return;
      ensureRow(sourceCard, edge.metadata?.clientContainer);
      ensureRow(targetCard, edge.metadata?.serverContainer);
      const unresolved =
        edge.metadata?.unresolved === true ||
        !clientNode.parentId ||
        !serverNode.parentId;
      links.push({
        id: `${edge.id}:${links.length}`,
        source: sourceCard.key,
        target: targetCard.key,
        sourcePort: portOf(
          sourceCard,
          clientNode.type === "container" ? clientNode.name : undefined,
          "out",
        ),
        targetPort: portOf(
          targetCard,
          serverNode.type === "container" ? serverNode.name : undefined,
          "in",
        ),
        peer,
        depth: 0,
        client: clientNode.originalId,
        server: serverNode.originalId,
        protocol: edge.protocol ?? "tcp",
        connections: edge.metrics?.connections ?? 0,
        unresolved,
      });
    };

    for (const edge of view.edges) addLink(edge, false);
    let arcIndex = 0;
    for (const edge of view.peerEdges) {
      const before = links.length;
      addLink(edge, true);
      if (links.length > before) {
        links[links.length - 1].depth = ARC_DEPTH + arcIndex++ * ARC_STEP;
      }
    }

    // Rows added while resolving links (a container only the hop names) change
    // card heights, so stack the columns once more before handing them to G6.
    const stackedHeight = (column: Column) =>
      cards
        .filter((card) => card.column === column)
        .reduce((sum, card) => sum + card.height + ROW_GAP, 0);
    const columnTotals = [0, 1, 2].map((column) => stackedHeight(column as Column));
    const tallestColumn = Math.max(1, ...columnTotals);
    [0, 1, 2].forEach((column) => {
      let cursor = (tallestColumn - columnTotals[column]) / 2;
      cards
        .filter((card) => card.column === column)
        .forEach((card) => {
          card.y = cursor;
          cursor += card.height + ROW_GAP;
        });
    });

    return { cards, links };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, topology]);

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
        style: { stroke: "#64748b", lineWidth: 1.1, endArrow: true, endArrowType: "triangle" },
      },
    });
    graph.current = instance;
    void instance.render();
    instance.on("node:click", (event: unknown) => {
      const id = (event as { target?: { id?: string } }).target?.id;
      const card = cards.find((item) => item.key === id);
      if (card) onSelect(card.cardNodeId);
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
    const kind = (card: Card) => {
      const node = [...topology.nodes.values()].find(
        (candidate) => workloadOriginal(topology, candidate) === card.cardNodeId,
      );
      return node ? kindOf(node) : "workload";
    };

    const gNodes = cards.map((card) => {
      const fillKind = kind(card);
      return {
        id: card.key,
        style: {
          x: columnX[card.column],
          y: card.y + card.height / 2,
          size: [CARD.width, card.height] as [number, number],
          fill: KIND_FILL[fillKind] ?? KIND_FILL.workload,
          stroke: card.cardNodeId === view?.focus.originalId ? "#f59e0b" : KIND_STROKE[fillKind],
          lineWidth: card.cardNodeId === view?.focus.originalId ? 2 : 1,
          ports: portsFor(card.rows, card.height) as NodePortStyleProps[],
          labelText: [card.title, card.meta, ...card.rows].join("\n"),
        },
        data: { card: card.cardNodeId },
      };
    });

    const byKey = new Map(cards.map((card) => [card.key, card]));
    const gEdges = links
      .map((link) => {
        const source = byKey.get(link.source);
        const target = byKey.get(link.target);
        if (!source || !target) return null;
        const style: Record<string, unknown> = {
          stroke: "#64748b",
          lineWidth: 1 + Math.min(2.4, Math.log2(1 + link.connections) * 0.35),
          opacity: link.unresolved ? 0.55 : 0.9,
          lineDash: link.unresolved ? [4, 3] : undefined,
          endArrow: true,
          zIndex: 10,
        };
        if (link.peer && source.column === 0) {
          style.controlPoints = [
            [columnX[0] - link.depth, source.y + source.height / 2],
            [columnX[0] - link.depth, target.y + target.height / 2],
          ];
        } else if (link.peer) {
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
          data: {
            edge: {
              client: link.client,
              server: link.server,
              protocol: link.protocol,
              unresolved: link.unresolved,
            },
          },
        };
      })
      .filter(Boolean);

    instance.setData({ nodes: gNodes, edges: gEdges as never });
    (window as unknown as { __g6Neighborhood?: unknown }).__g6Neighborhood = {
      nodes: gNodes,
      edges: gEdges,
      graph: instance,
    };
    void instance.fitView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, links]);

  const zoom = useCallback((factor: number) => {
    const instance = graph.current;
    if (!instance) return;
    void instance.zoomTo(instance.getZoom() * factor);
  }, []);

  if (!view) {
    return (
      <div className="p-4 text-xs text-muted-foreground" data-testid="map-neighborhood">
        This node is not a workload; container hops need a workload focus.
      </div>
    );
  }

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
