import { expect, test } from "@playwright/test";

import type { ServiceMapEdge, ServiceMapNode, ServiceMapPayload } from "../types";
import { buildTopology, edgeMetrics, ids, nodeMetrics } from "./adapter";
import { diffTopology, hasStructuralChange } from "./diff";
import { projectMain, projectNeighbor } from "./projections";
import { renderableMain } from "./render";
import { TopologyStore } from "./store";

function node(partial: Partial<ServiceMapNode> & { id: string }): ServiceMapNode {
  return {
    namespace: "",
    workload: "",
    service: "",
    kind: "workload",
    rx_bytes: 0,
    tx_bytes: 0,
    connections: 0,
    retransmits: 0,
    pods: 1,
    ready: 1,
    instances: [],
    containers: [],
    ...partial,
  } as ServiceMapNode;
}

function edge(partial: Partial<ServiceMapEdge> & { client: string; server: string }): ServiceMapEdge {
  return {
    protocol: "tcp",
    client_container: "",
    server_container: "",
    client_pod: "",
    server_pod: "",
    connections: 1,
    retransmits: 0,
    tx_bytes: 0,
    rx_bytes: 0,
    rtt_us: 0,
    rtt_samples: 0,
    host: "",
    sql: "",
    ...partial,
  } as ServiceMapEdge;
}

function payload(nodes: ServiceMapNode[], edges: ServiceMapEdge[]): ServiceMapPayload {
  return {
    from_ns: 1,
    until_ns: 2,
    nodes,
    edges,
    truncated: false,
  } as ServiceMapPayload;
}

const A = node({
  id: "shop/a",
  namespace: "shop",
  workload: "a",
  service: "a",
  kind: "workload",
  pods: 2,
  ready: 1,
  containers: ["app", "proxy"],
  instances: [
    { name: "a-1", uid: "ua1", node: "w1", ready: true, phase: "Running" },
    { name: "a-2", uid: "ua2", node: "w1", ready: false, phase: "Pending" },
  ],
});
const B = node({
  id: "shop/b",
  namespace: "shop",
  workload: "b",
  service: "b",
  kind: "workload",
  containers: ["app"],
  instances: [{ name: "b-1", uid: "ub1", node: "w2", ready: true, phase: "Running" }],
});
const EXT = node({
  id: "203.0.113.9",
  namespace: "",
  kind: "external",
  pods: 0,
  ready: 0,
});

test("builds the k8s hierarchy from workload, pod, and container identity", () => {
  const topology = buildTopology(
    payload(
      [A, B, EXT],
      [
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua1",
          client_container: "app",
          server_pod: "ub1",
          server_container: "app",
          protocol: "http",
          connections: 3,
        }),
        edge({ client: "shop/b", server: "203.0.113.9", protocol: "tcp", connections: 2 }),
      ],
    ),
  );

  const workloadA = topology.nodes.get(ids.workload("shop/a"));
  expect(workloadA).toBeDefined();
  expect(workloadA?.type).toBe("workload");
  expect(workloadA?.health).toBe("degraded");

  const pods = [
    ...(topology.childrenByParent.get(ids.workload("shop/a")) ?? []),
  ];
  expect(pods).toHaveLength(2);
  const containers = [
    ...(topology.childrenByParent.get(ids.pod(ids.workload("shop/a"), "ua1")) ?? []),
  ];
  expect(containers).toHaveLength(2);
  expect(containers.map((id) => topology.nodes.get(id)?.name).sort()).toEqual(["app", "proxy"]);

  expect(topology.nodes.get(ids.workload("shop/b"))?.health).toBe("healthy");
  expect(topology.nodes.get(ids.external("203.0.113.9"))?.health).toBe("external");

  // No pod or container is invented for a node whose instances are missing.
  const bareNodes = buildTopology(
    payload([node({ id: "shop/c", namespace: "shop", workload: "c", pods: 3, ready: 2 })], []),
  );
  const barePods = [
    ...(bareNodes.childrenByParent.get(ids.workload("shop/c")) ?? []),
  ];
  expect(barePods).toHaveLength(0);
});

test("resolves container endpoints, degrades to pod, and marks unresolved containers", () => {
  const topology = buildTopology(
    payload(
      [A, B],
      [
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua1",
          client_container: "app",
          server_pod: "ub1",
          server_container: "app",
          protocol: "http",
        }),
        edge({
          client: "shop/a",
          server: "shop/b",
          client_container: "app",
          server_pod: "ub1",
          protocol: "tcp",
        }),
      ],
    ),
  );

  const resolved = [...topology.edges.values()][0];
  expect(topology.nodes.get(resolved.sourceId)?.type).toBe("container");
  expect(topology.nodes.get(resolved.sourceId)?.name).toBe("app");
  expect(topology.nodes.get(resolved.targetId)?.type).toBe("container");
  expect(resolved.metadata?.unresolved).toBe(false);

  const podFallback = [...topology.edges.values()].find((candidate) => candidate.protocol === "tcp");
  expect(podFallback).toBeDefined();
  if (!podFallback) return;
  expect(topology.nodes.get(podFallback.targetId)?.type).toBe("pod");
  expect(topology.nodes.get(podFallback.sourceId)?.type).toBe("container");
  expect(topology.nodes.get(podFallback.sourceId)?.parentId).toBe(ids.workload("shop/a"));
  expect(podFallback.metadata?.unresolved).toBe(true);
});

test("folds a same-name service into its workload and keeps an orphan service visible", () => {
  const serviceNode = node({
    id: "shop/d",
    namespace: "shop",
    workload: "d",
    service: "d",
    kind: "service",
  });
  const workloadD = node({
    id: "shop/d",
    namespace: "shop",
    workload: "d",
    service: "d",
    kind: "workload",
    instances: [],
  });
  const orphanService = node({
    id: "shop/e",
    namespace: "shop",
    workload: "e",
    service: "e",
    kind: "service",
  });

  const topology = buildTopology(
    payload(
      [A, workloadD, serviceNode, orphanService],
      [
        edge({ client: "shop/a", server: "shop/d", protocol: "http" }),
        edge({ client: "shop/a", server: "shop/e", protocol: "tcp" }),
      ],
    ),
  );

  expect(topology.nodes.get(ids.workload("shop/d"))).toBeDefined();
  expect(
    [...topology.nodes.values()].some(
      (candidate) => candidate.type === "service" && candidate.name === "d",
    ),
  ).toBe(false);
  expect(topology.unresolvedServices).toContain(ids.service("shop/e"));

  const toD = [...topology.edges.values()].find(
    (candidate) => candidate.targetId === ids.workload("shop/d"),
  );
  expect(toD).toBeDefined();
  const toE = [...topology.edges.values()].find(
    (candidate) => candidate.targetId === ids.service("shop/e"),
  );
  expect(toE).toBeDefined();
});

test("the main view rolls container hops up to one workload edge", () => {
  const topology = buildTopology(
    payload(
      [A, B, EXT],
      [
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua1",
          client_container: "app",
          server_pod: "ub1",
          server_container: "app",
          protocol: "http",
          connections: 3,
        }),
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua2",
          client_container: "proxy",
          server_pod: "ub1",
          server_container: "app",
          protocol: "tcp",
          connections: 4,
        }),
        edge({ client: "shop/b", server: "203.0.113.9", protocol: "tcp", connections: 2 }),
      ],
    ),
  );

  const main = projectMain(topology);
  expect(main.nodes.every((candidate) => !["pod", "container"].includes(candidate.type))).toBe(
    true,
  );

  const ab = main.edges.filter(
    (candidate) =>
      candidate.sourceId === ids.workload("shop/a") &&
      candidate.targetId === ids.workload("shop/b"),
  );
  expect(ab).toHaveLength(1);
  expect(ab[0].metrics.connections).toBe(7);
  expect(ab[0].originalIds).toHaveLength(2);
  expect(ab[0].protocols.sort()).toEqual(["http", "tcp"]);

  const external = main.edges.find(
    (candidate) => candidate.targetId === ids.external("203.0.113.9"),
  );
  expect(external?.type).toBe("EXTERNAL_CALL");
});

test("the neighbor view separates callers, callees, and unresolved hops", () => {
  const topology = buildTopology(
    payload(
      [A, B],
      [
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua1",
          client_container: "app",
          server_pod: "ub1",
          server_container: "app",
          protocol: "http",
        }),
        edge({
          client: "shop/b",
          server: "shop/a",
          client_pod: "ub1",
          client_container: "app",
          server_pod: "ua2",
          server_container: "proxy",
          protocol: "tcp",
        }),
        edge({
          client: "shop/a",
          server: "shop/b",
          client_pod: "ua2",
          client_container: "proxy",
          server_pod: "ub1",
          server_container: "",
          protocol: "tcp",
        }),
      ],
    ),
  );

  const neighborhood = projectNeighbor(topology, ids.workload("shop/a"));
  expect(neighborhood).not.toBeNull();
  if (!neighborhood) return;

  expect(neighborhood.focus.id).toBe(ids.workload("shop/a"));
  expect(
    neighborhood.selfNodes.some(
      (candidate) => candidate.type === "container" && candidate.name === "proxy",
    ),
  ).toBe(true);
  expect(neighborhood.callees.some((candidate) => candidate.name === "app")).toBe(true);
  expect(neighborhood.callers.some((candidate) => candidate.type === "container")).toBe(true);
  expect(neighborhood.unresolvedEdgeIds.length).toBeGreaterThan(0);
  expect(
    neighborhood.edges.every(
      (candidate) =>
        neighborhood.selfIds.includes(candidate.sourceId) ||
        neighborhood.selfIds.includes(candidate.targetId),
    ),
  ).toBe(true);
});

test("metrics-only updates are not structural, and ids stay stable", () => {
  const store = new TopologyStore();
  const base = payload(
    [A, B],
    [
      edge({
        client: "shop/a",
        server: "shop/b",
        client_pod: "ua1",
        client_container: "app",
        server_pod: "ub1",
        server_container: "app",
        protocol: "http",
        connections: 3,
      }),
    ],
  );

  const first = store.apply(base);
  expect(first.version).toBe(1);
  const sourceId = [...first.edges.values()][0].sourceId;

  const changed = structuredClone(base);
  changed.edges[0].connections = 9;
  const afterMetrics = store.apply(changed);

  expect(afterMetrics.version).toBe(2);
  expect([...afterMetrics.edges.values()][0].sourceId).toBe(sourceId);
  expect(store.update).not.toBeNull();
  if (!store.update) return;
  expect(hasStructuralChange(store.update)).toBe(false);
  expect(store.update.metric.edges.length).toBe(1);

  const grown = structuredClone(changed);
  grown.nodes.push(
    node({ id: "shop/c", namespace: "shop", workload: "c", kind: "workload", instances: [] }),
  );
  grown.edges.push(edge({ client: "shop/b", server: "shop/c", protocol: "tcp" }));
  store.apply(grown);

  expect(store.update).not.toBeNull();
  if (!store.update) return;
  expect(hasStructuralChange(store.update)).toBe(true);
  expect(store.update.structural.addedNodes).toContain(ids.workload("shop/c"));
  expect(diffTopology(first, first).structural.addedNodes).toHaveLength(0);
});

test("tolerates payloads that omit the optional endpoint fields", () => {
  // The API contract documents these fields, but a payload from an older agent
  // or a partially loaded window may not carry them. The layer must keep the
  // hop and mark it unresolved instead of throwing or dropping it.
  const payload: ServiceMapPayload = {
    from_ns: 0,
    until_ns: 1_000,
    nodes: [
      { id: "shop/a", namespace: "shop", workload: "a" } as ServiceMapNode,
      { id: "shop/b", namespace: "shop", workload: "b" } as ServiceMapNode,
    ],
    edges: [
      { client: "shop/a", server: "shop/b", protocol: "tcp" } as ServiceMapEdge,
    ],
  };

  const topology = buildTopology(payload, 1);
  expect(topology.nodes.has(ids.workload("shop/a"))).toBe(true);
  expect(topology.nodes.has(ids.workload("shop/b"))).toBe(true);

  // No pod or container attribution: the hop is real, but it can only be told
  // at workload granularity. That is not "unresolved"; it is the data's limit.
  const hop = [...topology.edges.values()][0];
  expect(hop.type).toBe("CALLS");
  expect(hop.sourceId).toBe(ids.workload("shop/a"));
  expect(hop.targetId).toBe(ids.workload("shop/b"));
  expect(hop.metadata?.unresolved).toBe(false);
  expect(projectMain(topology).edges).toHaveLength(1);

  // A named container with no pod is the case that must stay unresolved: the
  // layer keeps the container and marks it instead of inventing a pod.
  const attributed = buildTopology(
    {
      from_ns: 0,
      until_ns: 1,
      nodes: payload.nodes,
      edges: [
        { client: "shop/a", server: "shop/b", protocol: "tcp", client_container: "app" } as ServiceMapEdge,
      ],
    },
    2,
  );
  const loose = [...attributed.edges.values()][0];
  expect(loose.sourceId.startsWith("container:")).toBe(true);
  expect(loose.metadata?.unresolved).toBe(true);
});

test("a structure-preserving refresh takes the metric path", () => {
  const base: ServiceMapPayload = {
    from_ns: 0,
    until_ns: 1,
    nodes: [
      node({ id: "shop/a", namespace: "shop", workload: "a", connections: 3 }),
      node({ id: "shop/b", namespace: "shop", workload: "b", connections: 4 }),
    ],
    edges: [edge({ client: "shop/a", server: "shop/b", protocol: "tcp", connections: 3 })],
  };
  const store = new TopologyStore();
  const first = store.apply(base);
  const identity = first;

  const next = structuredClone(base);
  next.from_ns = 1;
  next.until_ns = 2;
  next.edges[0].connections = 9;
  const refreshed = store.apply(next);

  // The refresh patched the same graph instead of rebuilding it.
  expect(refreshed).toBe(identity);
  expect(store.update).not.toBeNull();
  expect(hasStructuralChange(store.update!)).toBe(false);
  expect(store.update!.metric.edges).toHaveLength(1);
  const refreshedEdge = [...refreshed.edges.values()][0];
  expect(refreshedEdge.metrics?.connections).toBe(9);
  expect(refreshed.window).toEqual({ fromNs: 1, untilNs: 2 });

  // A new replica is structural and must fall back to a rebuild.
  const scaled = structuredClone(next);
  scaled.nodes[0].instances = [{ name: "a-1", uid: "u1" } as never];
  scaled.nodes[0].pods = 1;
  scaled.nodes[0].ready = 1;
  store.apply(scaled);
  expect(store.update).not.toBeNull();
  expect(hasStructuralChange(store.update!)).toBe(true);
  expect(store.update!.structural.addedNodes.length + store.update!.structural.removedNodes.length).toBeGreaterThan(0);
});

test("a zero-edge node that disappears forces a structural update", () => {
  const store = new TopologyStore();
  const base = payload(
    [
      A,
      B,
      node({ id: "shop/quiet", namespace: "shop", workload: "quiet", kind: "workload" }),
    ],
    [edge({ client: "shop/a", server: "shop/b", protocol: "tcp", connections: 3 })],
  );
  const first = store.apply(base);

  // The node is connected to nothing, so no edge row mentions it; only the
  // wire node list does. Dropping it must still be reported as structural.
  const next = structuredClone(base);
  next.nodes = next.nodes.filter((candidate) => candidate.id !== "shop/quiet");
  const after = store.apply(next);

  expect(after).not.toBe(first);
  expect(store.update).not.toBeNull();
  expect(hasStructuralChange(store.update!)).toBe(true);
  expect(store.update!.structural.removedNodes).toContain(ids.workload("shop/quiet"));
});

test("a metrics-only refresh copies the payload's truncated flag", () => {
  const store = new TopologyStore();
  const base = payload(
    [A, B],
    [edge({ client: "shop/a", server: "shop/b", protocol: "tcp", connections: 1 })],
  );
  const first = store.apply(base);
  expect(first.truncated).toBe(false);

  const next = structuredClone(base);
  next.truncated = true;
  next.edges[0].connections = 2;
  const after = store.apply(next);

  expect(after).toBe(first);
  expect(after.truncated).toBe(true);
  expect(store.update).not.toBeNull();
  expect(hasStructuralChange(store.update!)).toBe(false);
});

test("reported zeros survive the wire adapter and render as zero RTT", () => {
  const wireNode = node({
    id: "shop/zero",
    namespace: "shop",
    workload: "zero",
    kind: "workload",
    connections: 0,
    retransmits: 0,
    rx_bytes: 0,
    tx_bytes: 0,
    cpu_ns: 0,
    pods: 0,
    ready: 0,
  });
  expect(nodeMetrics(wireNode)).toEqual({
    connections: 0,
    retransmits: 0,
    rxBytes: 0,
    txBytes: 0,
    cpuNs: 0,
    pods: 0,
    ready: 0,
  });

  const wireEdge = edge({
    client: "shop/zero",
    server: "shop/b",
    protocol: "tcp",
    connections: 0,
    retransmits: 0,
    tx_bytes: 0,
    rx_bytes: 0,
    rtt_us: 0,
    rtt_samples: 0,
  });
  expect(edgeMetrics(wireEdge)).toEqual({
    connections: 0,
    retransmits: 0,
    txBytes: 0,
    rxBytes: 0,
    rttUs: null,
    rttSamples: 0,
  });

  // A node with no reported fields stays absent rather than becoming zero.
  const bare = buildTopology(
    payload([{ id: "shop/bare", namespace: "shop", workload: "bare" } as ServiceMapNode], []),
  );
  const bareMetrics = bare.nodes.get(ids.workload("shop/bare"))?.metrics;
  expect(bareMetrics?.connections).toBeUndefined();
  expect(bareMetrics?.pods).toBeUndefined();

  // The renderer puts the mean RTT on the field the API and panels read.
  const topology = buildTopology(
    payload(
      [node({ id: "shop/a", namespace: "shop", workload: "a", pods: 0, ready: 0 }), B],
      [
        edge({
          client: "shop/a",
          server: "shop/b",
          protocol: "tcp",
          connections: 4,
          rtt_us: 37,
          rtt_samples: 2,
        }),
      ],
    ),
  );
  const rendered = renderableMain(projectMain(topology));
  const renderedEdge = rendered.edges[0] as ServiceMapEdge & { rtt_us_sum?: number };
  expect(renderedEdge.rtt_us).toBe(37);
  expect(renderedEdge.rtt_samples).toBe(2);
  expect(renderedEdge.rtt_us_sum).toBeUndefined();
});
