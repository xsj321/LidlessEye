// Structural vs metric diff between two canonical topologies.
//
// The update pipeline uses this to decide what can be a cheap visual buffer
// update (metrics) and what needs node/edge scaffolding (structure). A metrics
// refresh must never appear as a structural change.

import type { CanonicalTopology, TopologyEdge, TopologyNode, TopologyUpdate } from "./types";

export function sameNodeMetrics(
  a: TopologyNode["metrics"] | undefined,
  b: TopologyNode["metrics"] | undefined,
): boolean {
  return (
    a?.connections === b?.connections &&
    a?.retransmits === b?.retransmits &&
    a?.rxBytes === b?.rxBytes &&
    a?.txBytes === b?.txBytes &&
    a?.cpuNs === b?.cpuNs &&
    a?.pods === b?.pods &&
    a?.ready === b?.ready
  );
}

export function sameEdgeMetrics(
  a: TopologyEdge["metrics"] | undefined,
  b: TopologyEdge["metrics"] | undefined,
): boolean {
  return (
    a?.connections === b?.connections &&
    a?.retransmits === b?.retransmits &&
    a?.txBytes === b?.txBytes &&
    a?.rxBytes === b?.rxBytes &&
    a?.rttUs === b?.rttUs &&
    a?.rttSamples === b?.rttSamples
  );
}

export function diffTopology(
  previous: CanonicalTopology,
  next: CanonicalTopology,
): TopologyUpdate {
  const addedNodes: string[] = [];
  const removedNodes: string[] = [];
  const reparented: string[] = [];
  const changedNodes: string[] = [];

  for (const [id, node] of next.nodes) {
    const before = previous.nodes.get(id);
    if (!before) {
      addedNodes.push(id);
      continue;
    }
    if ((before.parentId ?? "") !== (node.parentId ?? "")) reparented.push(id);
    if (
      !sameNodeMetrics(before.metrics, node.metrics) ||
      before.health !== node.health ||
      before.name !== node.name
    ) {
      changedNodes.push(id);
    }
  }
  for (const id of previous.nodes.keys()) {
    if (!next.nodes.has(id)) removedNodes.push(id);
  }

  const addedEdges: string[] = [];
  const removedEdges: string[] = [];
  const changedEdges: string[] = [];

  for (const [id, edge] of next.edges) {
    const before = previous.edges.get(id);
    if (!before) {
      addedEdges.push(id);
      continue;
    }
    if (
      !sameEdgeMetrics(before.metrics, edge.metrics) ||
      before.active !== edge.active
    ) {
      changedEdges.push(id);
    }
  }
  for (const id of previous.edges.keys()) {
    if (!next.edges.has(id)) removedEdges.push(id);
  }

  return {
    structural: { addedNodes, removedNodes, addedEdges, removedEdges, reparented },
    metric: { nodes: changedNodes, edges: changedEdges },
    version: next.version,
  };
}

export function hasStructuralChange(update: TopologyUpdate): boolean {
  const s = update.structural;
  return (
    s.addedNodes.length > 0 ||
    s.removedNodes.length > 0 ||
    s.addedEdges.length > 0 ||
    s.removedEdges.length > 0 ||
    s.reparented.length > 0
  );
}
