// Rendering adapter: canonical main view → the flat card/edge shape the G6
// renderer consumes. The renderer never reads canonical ids or hierarchy; it
// only paints what this file hands it. Neighbour rendering will get its own
// adapter in phase 4.

import type { ServiceMapEdge, ServiceMapNode } from "../types";
import type { MainView, MainViewEdge } from "./projections";
import type { TopologyNode } from "./types";

function kindOf(node: TopologyNode): string {
  switch (node.type) {
    case "workload":
      return "workload";
    case "external_host":
      return "external";
    case "service":
      return "service";
    default:
      return node.originalType || "unknown";
  }
}

function toNode(node: TopologyNode): ServiceMapNode {
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  const pods = node.metrics?.pods ?? 0;
  const ready = node.metrics?.ready ?? 0;
  return {
    id: node.originalId,
    namespace: node.namespace,
    workload: String(metadata.workload ?? ""),
    service: node.name,
    kind: kindOf(node),
    rx_bytes: node.metrics?.rxBytes ?? 0,
    tx_bytes: node.metrics?.txBytes ?? 0,
    connections: node.metrics?.connections ?? 0,
    retransmits: node.metrics?.retransmits ?? 0,
    pods,
    ready,
    instances: [],
    containers: [],
    runtime: String(metadata.runtime ?? ""),
  } as ServiceMapNode;
}

function toEdge(edge: MainViewEdge): ServiceMapEdge {
  return {
    client: edge.sourceId,
    server: edge.targetId,
    protocol: edge.protocols[0] ?? "tcp",
    client_container: "",
    server_container: "",
    client_pod: "",
    server_pod: "",
    connections: edge.metrics?.connections ?? 0,
    retransmits: edge.metrics?.retransmits ?? 0,
    tx_bytes: edge.metrics?.txBytes ?? 0,
    rx_bytes: edge.metrics?.rxBytes ?? 0,
    rtt_us_sum: edge.metrics?.rttUs ?? 0,
    rtt_samples: edge.metrics?.rttSamples ?? 0,
    host: "",
    sql: "",
  } as ServiceMapEdge;
}

/**
 * Main view ids are canonical (`workload:shop/a`, `external:…`), but the G6
 * renderer and the node panel speak the API's original ids. Translate here so
 * selection keeps working without leaking two id spaces into components.
 */
export function renderableMain(view: MainView): {
  nodes: ServiceMapNode[];
  edges: ServiceMapEdge[];
} {
  // `unknown` endpoints (an id no node reported) stay in the canonical
  // topology for honesty, but they get no card: drawing a card for every ghost
  // id would invent a workload the cluster never reported. Their edges drop
  // with them.
  const drawable = view.nodes.filter((node) => node.type !== "unknown");
  const original = new Map<string, string>();
  for (const node of drawable) original.set(node.id, node.originalId);

  const nodes = drawable.map(toNode);
  const edges = view.edges
    .map((edge) => {
      const client = original.get(edge.sourceId);
      const server = original.get(edge.targetId);
      if (!client || !server) return null;
      return toEdge({ ...edge, sourceId: client, targetId: server });
    })
    .filter((edge): edge is ServiceMapEdge => edge != null);

  return { nodes, edges };
}
