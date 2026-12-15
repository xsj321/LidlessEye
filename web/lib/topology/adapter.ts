// Adapter: `/api/v1/servicemap` payload -> canonical topology.
//
// Rules, in order of importance:
// 1. Never invent an entity. A pod exists only when the agent reported an
//    instance; a container exists only when the workload declares it or an edge
//    names it. Anything else is `unresolved`, not a fake pod.
// 2. Endpoints resolve as deep as the evidence allows: container -> pod ->
//    workload/service/external. A hop that cannot be narrowed keeps its widest
//    honest endpoint and is flagged unresolved.
// 3. ClusterIP service nodes are folded into a same-named workload when one
//    exists; otherwise the service stays a canonical node and the main view
//    renders it as an unresolved endpoint instead of dropping the hop.
// 4. Original ids are preserved on every node and edge.

import type { ServiceMapEdge, ServiceMapNode, ServiceMapPayload } from "../types";
import {
  emptyTopology,
  uniqueId,
  type CanonicalTopology,
  type EdgeMetrics,
  type HealthState,
  type NodeMetrics,
  type TopologyEdge,
  type TopologyNode,
  type WireIndex,
} from "./types";

const SEP = "\u0001";

export const ids = {
  workload: (original: string) => `workload:${original}`,
  service: (original: string) => `service:${original}`,
  external: (original: string) => `external:${original}`,
  pod: (workloadId: string, uidOrName: string) => `pod:${workloadId}:${uidOrName}`,
  container: (podId: string, name: string) => `container:${podId}:${name}`,
  /** A container the agent named but no replica list placed on a pod. */
  looseContainer: (workloadId: string, name: string) =>
    `container:${workloadId}:?/${name}`,
  unknown: (original: string) => `unknown:${original}`,
};

function workloadHealth(node: ServiceMapNode): HealthState {
  const pods = node.pods ?? 0;
  const ready = node.ready ?? 0;
  if (pods <= 0) return "unknown";
  return ready >= pods ? "healthy" : "degraded";
}

function sum(a: number | undefined, b: number | undefined): number | undefined {
  if (a == null && b == null) return undefined;
  return (a ?? 0) + (b ?? 0);
}

export function nodeMetrics(node: ServiceMapNode): NodeMetrics {
  // `?? undefined` keeps a reported zero distinct from an absent field: a
  // workload with 0 pods or a service with 0 connections is a real reading.
  return {
    connections: node.connections ?? undefined,
    retransmits: node.retransmits ?? undefined,
    rxBytes: node.rx_bytes ?? undefined,
    txBytes: node.tx_bytes ?? undefined,
    cpuNs: node.cpu_ns ?? undefined,
    pods: node.pods ?? undefined,
    ready: node.ready ?? undefined,
  };
}

export function edgeMetrics(edge: ServiceMapEdge): EdgeMetrics {
  const samples = edge.rtt_samples ?? 0;
  return {
    connections: edge.connections ?? undefined,
    retransmits: edge.retransmits ?? undefined,
    txBytes: edge.tx_bytes ?? undefined,
    rxBytes: edge.rx_bytes ?? undefined,
    rttUs: samples > 0 ? (edge.rtt_us ?? 0) : null,
    rttSamples: edge.rtt_samples ?? undefined,
  };
}

export function mergeEdgeMetrics(into: EdgeMetrics | undefined, add: EdgeMetrics | undefined): EdgeMetrics {
  if (!intoSomething(into)) return { ...add };
  if (!intoSomething(add)) return { ...into };
  const a = into as EdgeMetrics;
  const b = add as EdgeMetrics;
  const aSamples = a.rttSamples ?? 0;
  const bSamples = b.rttSamples ?? 0;
  const weighted =
    aSamples + bSamples > 0
      ? ((a.rttUs ?? 0) * aSamples + (b.rttUs ?? 0) * bSamples) / (aSamples + bSamples)
      : a.rttUs ?? b.rttUs ?? null;
  return {
    connections: sum(a.connections, b.connections),
    retransmits: sum(a.retransmits, b.retransmits),
    txBytes: sum(a.txBytes, b.txBytes),
    rxBytes: sum(a.rxBytes, b.rxBytes),
    rttUs: weighted,
    // Keep a reported zero-samples count distinct from "not reported".
    rttSamples:
      a.rttSamples == null && b.rttSamples == null ? undefined : aSamples + bSamples,
  };
}

function intoSomething(value: EdgeMetrics | undefined): boolean {
  if (value == null) return false;
  return (
    value.connections != null ||
    value.retransmits != null ||
    value.txBytes != null ||
    value.rxBytes != null ||
    value.rttUs != null ||
    value.rttSamples != null
  );
}

function link(topology: CanonicalTopology, parentId: string, childId: string): void {
  const children = topology.childrenByParent.get(parentId) ?? new Set<string>();
  children.add(childId);
  topology.childrenByParent.set(parentId, children);
}

function indexNode(topology: CanonicalTopology, node: TopologyNode): void {
  topology.nodes.set(node.id, node);
  if (node.parentId) link(topology, node.parentId, node.id);
}

function ensureContainer(
  topology: CanonicalTopology,
  parentId: string,
  name: string,
  resolvedPod: boolean,
): string {
  const id = resolvedPod ? ids.container(parentId, name) : ids.looseContainer(parentId, name);
  if (!topology.nodes.has(id)) {
    indexNode(topology, {
      id,
      type: "container",
      originalId: name,
      parentId,
      name,
      metadata: { container: name, podResolved: resolvedPod },
      health: resolvedPod ? "unknown" : "unknown",
      unresolved: !resolvedPod,
    });
  }
  return id;
}

interface Endpoint {
  id: string;
  unresolved: boolean;
}

/**
 * Resolve one side of a wire edge.
 *
 * `baseId` is the canonical workload/service/external node. `podUid` and
 * `container` are the agent's attribution; empty strings mean "not observed",
 * which is different from "observed and unnamed".
 */
function resolveEndpoint(
  topology: CanonicalTopology,
  baseId: string,
  nodeType: string | undefined,
  podUid: string,
  container: string,
): Endpoint {
  if (nodeType !== "workload") {
    return { id: baseId, unresolved: false };
  }

  const podId = podUid ? ids.pod(baseId, podUid) : null;
  const podExists = podId != null && topology.nodes.has(podId);

  if (podExists && podId) {
    if (container) {
      return { id: ensureContainer(topology, podId, container, true), unresolved: false };
    }
    // The pod is known, the container is not.
    return { id: podId, unresolved: true };
  }

  if (container) {
    return { id: ensureContainer(topology, baseId, container, false), unresolved: true };
  }

  return { id: baseId, unresolved: false };
}

function findNodeByOriginal(
  topology: CanonicalTopology,
  originalId: string,
): TopologyNode | undefined {
  const workload = topology.nodes.get(ids.workload(originalId));
  if (workload) return workload;
  const service = topology.nodes.get(ids.service(originalId));
  if (service) return service;
  const external = topology.nodes.get(ids.external(originalId));
  if (external) return external;
  return topology.nodes.get(ids.unknown(originalId));
}

function describeNode(node: ServiceMapNode): TopologyNode {
  const kind = node.kind ?? "workload";
  const metrics = nodeMetrics(node);
  if (kind === "external") {
    return {
      id: ids.external(node.id),
      type: "external_host",
      originalId: node.id,
      originalType: "external",
      name: node.service ?? node.id,
      namespace: node.namespace,
      metadata: {},
      health: "external",
      metrics,
    };
  }
  if (kind === "service") {
    return {
      id: ids.service(node.id),
      type: "service",
      originalId: node.id,
      originalType: "service",
      name: node.service ?? node.id.split("/").pop() ?? node.id,
      namespace: node.namespace,
      metadata: { containers: node.containers ?? [], instances: node.instances ?? [] },
      health: "unknown",
      metrics,
    };
  }
  return {
    id: ids.workload(node.id),
    type: "workload",
    originalId: node.id,
    originalType: "workload",
    name: node.service ?? node.workload ?? node.id.split("/").pop() ?? node.id,
    namespace: node.namespace,
    metadata: {
      workload: node.workload ?? "",
      containers: node.containers ?? [],
      instances: node.instances ?? [],
      runtime: node.runtime ?? "",
    },
    health: workloadHealth(node),
    metrics,
  };
}

/** Identity of one wire row, independent of which canonical rows it resolves
 *  to. A refresh with the same keys can copy metrics instead of rebuilding. */
export function wireEdgeKey(wire: ServiceMapEdge): string {
  // Template concatenation, not uniqueId(array): this runs for every wire row
  // on every refresh and the array allocation dominated the metric path.
  return `${wire.client}\u0001${wire.server}\u0001${wire.protocol}\u0001${wire.client_pod}\u0001${wire.server_pod}\u0001${wire.client_container}\u0001${wire.server_container}\u0001${wire.host}\u0001${wire.sql}`;
}

/** Structure that a metric-only refresh must not change: replica identities,
 *  declared containers, and the gauges that decide how many cards exist. */
export function wireShape(node: ServiceMapNode): string {
  const uids = (node.instances ?? [])
    .map((instance) => instance.uid || instance.name)
    .sort()
    .join(",");
  const containers = [...(node.containers ?? [])].sort().join(",");
  return `${node.kind ?? "workload"}|${node.pods ?? 0}|${node.ready ?? 0}|${uids}|${containers}`;
}

export function buildTopology(payload: ServiceMapPayload, version = 0): CanonicalTopology {
  const topology = emptyTopology(version);
  topology.window = { fromNs: payload.from_ns, untilNs: payload.until_ns };
  topology.truncated = payload.truncated ?? false;
  const index: WireIndex = { nodes: new Map(), edges: new Map(), shape: new Map() };
  topology.index = index;

  // 1. Node pass. Services are kept canonical for now; the fold below decides
  // whether they become aliases of a workload.
  for (const node of payload.nodes) {
    const canonical = describeNode(node);
    indexNode(topology, canonical);
    index.nodes.set(node.id, canonical.id);
    index.shape.set(canonical.id, wireShape(node));
  }

  // 2. Fold a ClusterIP service into a workload that shares its ns/name. The
  // service node survives only when no workload answers to that name.
  const serviceAlias = new Map<string, string>();
  for (const node of payload.nodes) {
    if ((node.kind ?? "workload") !== "service") continue;
    const workloadId = ids.workload(node.id);
    if (topology.nodes.has(workloadId)) {
      serviceAlias.set(ids.service(node.id), workloadId);
      index.nodes.set(node.id, workloadId);
      topology.nodes.delete(ids.service(node.id));
    } else {
      topology.unresolvedServices.add(ids.service(node.id));
    }
  }

  // 3. Pods and containers, from the replica gauge and the declared container
  // list. Only reported replicas become pods.
  for (const node of payload.nodes) {
    if ((node.kind ?? "workload") !== "workload") continue;
    const workloadId = ids.workload(node.id);
    const instances = node.instances ?? [];
    for (const instance of instances) {
      const key = instance.uid || instance.name;
      if (!key) continue;
      const podId = ids.pod(workloadId, key);
      indexNode(topology, {
        id: podId,
        type: "pod",
        originalId: instance.uid || instance.name,
        parentId: workloadId,
        namespace: node.namespace,
        name: instance.name || instance.uid || key,
        metadata: {
          uid: instance.uid ?? "",
          node: instance.node ?? "",
          ready: instance.ready ?? null,
          phase: instance.phase ?? "",
        },
        health:
          instance.ready === true ? "healthy" : instance.ready === false ? "degraded" : "unknown",
      });
      for (const container of node.containers ?? []) {
        if (container) ensureContainer(topology, podId, container, true);
      }
    }
  }

  // 4. Edge pass. Every wire row becomes one canonical edge; repeated rows for
  // the same endpoints and protocol merge their counters.
  for (const wire of payload.edges) {
    const clientNode = findNodeByOriginal(topology, wire.client);
    const serverNode = findNodeByOriginal(topology, wire.server);

    const client =
      clientNode ??
      unresolvedNode(topology, wire.client, "client");
    const server =
      serverNode ??
      unresolvedNode(topology, wire.server, "server");
    // Unknown endpoints still need a wire→canonical mapping for refreshes.
    index.nodes.set(wire.client, client.id);
    index.nodes.set(wire.server, server.id);

    const clientBase = serviceAlias.get(client.id) ?? client.id;
    const serverBase = serviceAlias.get(server.id) ?? server.id;

    const from = resolveEndpoint(
      topology,
      clientBase,
      client.originalType,
      wire.client_pod ?? "",
      wire.client_container ?? "",
    );
    const to = resolveEndpoint(
      topology,
      serverBase,
      server.originalType,
      wire.server_pod ?? "",
      wire.server_container ?? "",
    );

    const type =
      serverNode?.type === "external_host" ? "EXTERNAL_CALL" : "CALLS";

    const id = `edge:${uniqueId([
      from.id,
      to.id,
      wire.protocol,
      wire.client_pod,
      wire.server_pod,
      wire.client_container,
      wire.server_container,
      wire.host,
      wire.sql,
    ])}`;
    index.edges.set(wireEdgeKey(wire), id);

    const edge: TopologyEdge = {
      id,
      sourceId: from.id,
      targetId: to.id,
      type,
      originalIds: [uniqueId([wire.client, wire.server, wire.protocol, wire.host, wire.sql])],
      protocol: wire.protocol || undefined,
      metrics: edgeMetrics(wire),
      active: (wire.connections ?? 0) > 0,
      metadata: {
        host: wire.host || undefined,
        sql: wire.sql || undefined,
        clientContainer: wire.client_container || undefined,
        serverContainer: wire.server_container || undefined,
        clientPod: wire.client_pod || undefined,
        serverPod: wire.server_pod || undefined,
        unresolved: from.unresolved || to.unresolved,
      },
    };

    const existing = topology.edges.get(id);
    if (existing) {
      existing.metrics = mergeEdgeMetrics(existing.metrics, edge.metrics);
      existing.originalIds.push(...edge.originalIds);
      existing.metadata = { ...existing.metadata, ...edge.metadata };
    } else {
      topology.edges.set(id, edge);
    }
  }

  // 5. Index edges both ways for O(1) neighbour lookups.
  for (const edge of topology.edges.values()) {
    addToSetMap(topology.outgoingByNode, edge.sourceId, edge.id);
    addToSetMap(topology.incomingByNode, edge.targetId, edge.id);
  }

  return topology;
}

function unresolvedNode(
  topology: CanonicalTopology,
  originalId: string,
  side: "client" | "server",
): TopologyNode {
  const id = ids.unknown(originalId);
  const existing = topology.nodes.get(id);
  if (existing) return existing;
  const node: TopologyNode = {
    id,
    type: "unknown",
    originalId,
    name: originalId,
    metadata: { side },
    health: "unknown",
    unresolved: true,
  };
  indexNode(topology, node);
  return node;
}

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key) ?? new Set<string>();
  set.add(value);
  map.set(key, set);
}

export { SEP };
