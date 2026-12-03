// Structural vs metric diff between two canonical topologies.
//
// The update pipeline uses this to decide what can be a cheap visual buffer
// update (metrics) and what needs node/edge scaffolding (structure). A metrics
// refresh must never appear as a structural change.

import type { CanonicalTopology, TopologyUpdate } from "./types";

function metricsSignature(value: unknown): string {
  return JSON.stringify(value ?? null);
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
      metricsSignature(before.metrics) !== metricsSignature(node.metrics) ||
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
      metricsSignature(before.metrics) !== metricsSignature(edge.metrics) ||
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
