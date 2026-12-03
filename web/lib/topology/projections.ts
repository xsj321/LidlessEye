// View-model projections over the canonical topology.
//
// The main view answers "which workload talks to which workload / external
// host" and aggregates the container-level rows. The neighbour view answers
// "which container talks to which container" and keeps every pod and container
// identity. Neither projection mutates the topology or invents entities.

import type {
  CanonicalTopology,
  EdgeMetrics,
  TopologyEdge,
  TopologyNode,
} from "./types";

export interface MainViewEdge {
  id: string;
  sourceId: string;
  targetId: string;
  type: TopologyEdge["type"];
  protocols: string[];
  originalIds: string[];
  metrics: EdgeMetrics;
  unresolved: boolean;
}

export interface MainView {
  nodes: TopologyNode[];
  edges: MainViewEdge[];
  truncated: boolean;
  window?: CanonicalTopology["window"];
}

export interface NeighborView {
  focus: TopologyNode;
  /** Focus workload plus its pods and containers (hierarchy preserved). */
  selfNodes: TopologyNode[];
  /** Ids of `selfNodes`, for edge membership checks. */
  selfIds: string[];
  callers: TopologyNode[];
  callees: TopologyNode[];
  edges: TopologyEdge[];
  /** Caller↔caller or callee↔callee hops, drawn as arcs outside the columns. */
  peerEdges: TopologyEdge[];
  /** Edges whose width could not be resolved to a container on both ends. */
  unresolvedEdgeIds: string[];
}

function addMetrics(into: EdgeMetrics, next: EdgeMetrics | undefined): EdgeMetrics {
  if (!next) return into;
  const aSamples = into.rttSamples ?? 0;
  const bSamples = next.rttSamples ?? 0;
  const weighted =
    aSamples + bSamples > 0
      ? ((into.rttUs ?? 0) * aSamples + (next.rttUs ?? 0) * bSamples) / (aSamples + bSamples)
      : into.rttUs ?? next.rttUs ?? null;
  return {
    connections: sumMaybe(into.connections, next.connections),
    retransmits: sumMaybe(into.retransmits, next.retransmits),
    txBytes: sumMaybe(into.txBytes, next.txBytes),
    rxBytes: sumMaybe(into.rxBytes, next.rxBytes),
    rttUs: weighted,
    rttSamples: aSamples + bSamples || undefined,
  };
}

function sumMaybe(a: number | undefined, b: number | undefined): number | undefined {
  if (a == null && b == null) return undefined;
  return (a ?? 0) + (b ?? 0);
}

function rootOf(topology: CanonicalTopology, id: string): TopologyNode | undefined {
  let node = topology.nodes.get(id);
  const seen = new Set<string>();
  while (node?.parentId && !seen.has(node.id)) {
    seen.add(node.id);
    const parent = topology.nodes.get(node.parentId);
    if (!parent) break;
    node = parent;
  }
  return node;
}

/**
 * Main view: workloads, external hosts, and the unresolved endpoints the data
 * genuinely cannot name (ClusterIP services with no same-name workload).
 * Pods and containers never appear as nodes here, and their hops are rolled up
 * to the owning workload so the same pair is one edge.
 */
export function projectMain(topology: CanonicalTopology): MainView {
  const nodes = [...topology.nodes.values()].filter(
    (node) =>
      node.type === "workload" ||
      node.type === "external_host" ||
      node.type === "service" ||
      node.type === "unknown",
  );

  const byPair = new Map<string, MainViewEdge>();
  for (const edge of topology.edges.values()) {
    const source = rootOf(topology, edge.sourceId);
    const target = rootOf(topology, edge.targetId);
    if (!source || !target) continue;
    if (source.type === "pod" || source.type === "container") continue;
    if (target.type === "pod" || target.type === "container") continue;

    const key = `${source.id}\u0002${target.id}`;
    const existing = byPair.get(key);
    if (existing) {
      existing.metrics = addMetrics(existing.metrics, edge.metrics);
      existing.originalIds.push(...edge.originalIds);
      if (edge.protocol && !existing.protocols.includes(edge.protocol)) {
        existing.protocols.push(edge.protocol);
      }
      existing.unresolved = existing.unresolved || edge.metadata?.unresolved === true;
      continue;
    }
    byPair.set(key, {
      id: `main:${key}`,
      sourceId: source.id,
      targetId: target.id,
      type: target.type === "external_host" ? "EXTERNAL_CALL" : edge.type,
      protocols: edge.protocol ? [edge.protocol] : [],
      originalIds: [...edge.originalIds],
      metrics: { ...(edge.metrics ?? {}) },
      unresolved: edge.metadata?.unresolved === true,
    });
  }

  return {
    nodes,
    edges: [...byPair.values()],
    truncated: topology.truncated ?? false,
    window: topology.window,
  };
}

function descendants(topology: CanonicalTopology, root: string): Set<string> {
  const out = new Set<string>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const child of topology.childrenByParent.get(current) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/**
 * Neighbour view for one workload: its pods/containers plus every container
 * hop that starts or ends inside it. A hop whose endpoint is not a container
 * stays in `edges` with `metadata.unresolved` set and its id repeated in
 * `unresolvedEdgeIds` so the UI can render uncertainty instead of guessing.
 */
export function projectNeighbor(
  topology: CanonicalTopology,
  requestedId: string,
): NeighborView | null {
  // Callers hold the map payload's id ("shop/a"), the topology holds canonical
  // ids ("workload:shop/a"); accept either so the panel can keep using the
  // selected node it already has.
  let focus = topology.nodes.get(requestedId);
  if (!focus) {
    for (const node of topology.nodes.values()) {
      if (node.originalId === requestedId) {
        focus = node;
        break;
      }
    }
  }
  if (!focus || focus.type !== "workload") return null;
  const focusId = focus.id;

  const selfIds = descendants(topology, focusId);
  const selfNodes = [...selfIds]
    .map((id) => topology.nodes.get(id))
    .filter((node): node is TopologyNode => node != null)
    .sort((a, b) => {
      const order: Record<string, number> = {
        workload: 0,
        pod: 1,
        container: 2,
      };
      return (order[a.type] ?? 9) - (order[b.type] ?? 9);
    });

  const edges: TopologyEdge[] = [];
  const callerIds = new Set<string>();
  const calleeIds = new Set<string>();

  for (const edgeId of new Set([
    ...iterIds(topology, selfIds, topology.outgoingByNode),
    ...iterIds(topology, selfIds, topology.incomingByNode),
  ])) {
    const edge = topology.edges.get(edgeId);
    if (!edge) continue;
    const fromInside = selfIds.has(edge.sourceId);
    const toInside = selfIds.has(edge.targetId);
    if (fromInside && toInside) continue;
    edges.push(edge);
    if (!fromInside) callerIds.add(edge.sourceId);
    if (!toInside) calleeIds.add(edge.targetId);
  }

  const pick = (ids: Set<string>) =>
    [...ids]
      .map((id) => topology.nodes.get(id))
      .filter((node): node is TopologyNode => node != null)
      .sort((a, b) => a.name.localeCompare(b.name));

  const peerEdges: TopologyEdge[] = [];
  for (const edge of topology.edges.values()) {
    const fromCaller = callerIds.has(edge.sourceId) && callerIds.has(edge.targetId);
    const fromCallee = calleeIds.has(edge.sourceId) && calleeIds.has(edge.targetId);
    if (fromCaller || fromCallee) peerEdges.push(edge);
  }

  return {
    focus,
    selfNodes,
    selfIds: [...selfIds],
    callers: pick(callerIds),
    callees: pick(calleeIds),
    edges,
    peerEdges,
    unresolvedEdgeIds: edges.filter((e) => e.metadata?.unresolved).map((e) => e.id),
  };
}

function iterIds(
  topology: CanonicalTopology,
  roots: Set<string>,
  index: Map<string, Set<string>>,
): Set<string> {
  const out = new Set<string>();
  for (const id of roots) {
    for (const edgeId of index.get(id) ?? []) out.add(edgeId);
  }
  return out;
}

/** Does this edge land on a container row on both ends? */
export function isContainerHop(edge: TopologyEdge, topology: CanonicalTopology): boolean {
  const source = topology.nodes.get(edge.sourceId);
  const target = topology.nodes.get(edge.targetId);
  return source?.type === "container" && target?.type === "container";
}
