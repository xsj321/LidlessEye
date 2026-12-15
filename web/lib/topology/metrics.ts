// Metric-only refresh path.
//
// The API sends the full window on every refresh. When the wire structure is
// identical (same nodes, replica ids, containers, and edge rows), rebuilding
// the canonical graph is wasted work: the ids are already in `topology.index`.
// This module copies the new counters onto the existing objects and returns the
// metric delta. Anything structural returns null and the caller rebuilds.

import type { ServiceMapPayload } from "../types";
import {
  edgeMetrics,
  mergeEdgeMetrics,
  nodeMetrics,
  wireEdgeKey,
  wireShape,
} from "./adapter";
import { sameEdgeMetrics, sameNodeMetrics } from "./diff";
import type { CanonicalTopology, EdgeMetrics, TopologyUpdate } from "./types";

export interface MetricApply {
  topology: CanonicalTopology;
  update: TopologyUpdate;
}

export function applyWireMetrics(
  previous: CanonicalTopology,
  payload: ServiceMapPayload,
): MetricApply | null {
  const index = previous.index;
  if (!index) return null;

  // 1. Every wire node must already be known, with the same replicas and
  //    containers. A new pod or a scale-down is structural.
  const currentNodeIds = new Set<string>();
  for (const wire of payload.nodes) {
    const canonicalId = index.nodes.get(wire.id);
    if (!canonicalId) return null;
    const existing = previous.nodes.get(canonicalId);
    if (!existing) return null;
    if (index.shape.get(canonicalId) !== wireShape(wire)) return null;
    currentNodeIds.add(canonicalId);
  }

  // 1b. The reverse must hold too: a node that came from the wire node list
  //     (a workload or external host with no edges, say) disappearing from the
  //     payload is structural, not a metrics update. Pods and containers are
  //     implied by the shape check above; unknowns by the edge check below.
  for (const id of previous.nodes.keys()) {
    if (index.shape.has(id) && !currentNodeIds.has(id)) return null;
  }

  // 2. Every wire row must map to an existing canonical edge, and the set of
  //    canonical edges must be fully covered — otherwise an edge disappeared.
  const covered = new Set<string>();
  for (const wire of payload.edges) {
    const edgeId = index.edges.get(wireEdgeKey(wire));
    if (!edgeId || !previous.edges.has(edgeId)) return null;
    covered.add(edgeId);
  }
  if (covered.size !== previous.edges.size) return null;

  const changedNodes: string[] = [];
  for (const wire of payload.nodes) {
    const canonicalId = index.nodes.get(wire.id);
    if (!canonicalId) continue;
    const node = previous.nodes.get(canonicalId);
    if (!node) continue;
    // A folded ClusterIP and its workload share one canonical node; the
    // service row is a routing alias and must not overwrite workload gauges.
    if ((wire.kind ?? "workload") === "service" && node.type === "workload") continue;
    const next = nodeMetrics(wire);
    if (sameNodeMetrics(node.metrics, next)) continue;
    node.metrics = next;
    changedNodes.push(canonicalId);
  }

  const totals = new Map<string, EdgeMetrics | undefined>();
  for (const wire of payload.edges) {
    const edgeId = index.edges.get(wireEdgeKey(wire));
    if (!edgeId) continue;
    totals.set(edgeId, mergeEdgeMetrics(totals.get(edgeId), edgeMetrics(wire)));
  }

  const changedEdges: string[] = [];
  for (const [id, edge] of previous.edges) {
    const next = totals.get(id);
    if (sameEdgeMetrics(edge.metrics, next)) continue;
    edge.metrics = next ?? {};
    edge.active = (next?.connections ?? 0) > 0;
    changedEdges.push(id);
  }

  previous.version += 1;
  previous.window = { fromNs: payload.from_ns, untilNs: payload.until_ns };
  previous.truncated = payload.truncated ?? false;
  return {
    topology: previous,
    update: {
      structural: {
        addedNodes: [],
        removedNodes: [],
        addedEdges: [],
        removedEdges: [],
        reparented: [],
      },
      metric: { nodes: changedNodes, edges: changedEdges },
      version: previous.version,
    },
  };
}
