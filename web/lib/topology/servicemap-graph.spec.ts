import { expect, test } from "@playwright/test";

import type { ServiceMapEdge, ServiceMapNode } from "../types";
import { expandCronJobPods, groupCronJobs, mergeParallelEdges, visibleMap } from "../servicemap-graph";

const node = (id: string, partial: Partial<ServiceMapNode> = {}): ServiceMapNode => ({
  id,
  kind: "workload",
  pods: 1,
  ready: 1,
  connections: 1,
  ...partial,
});

function edge(partial: Partial<ServiceMapEdge>): ServiceMapEdge {
  return {
    client: "shop/a",
    server: "shop/b",
    protocol: "tcp",
    client_container: "app",
    server_container: "app",
    client_pod: "ua",
    server_pod: "ub",
    connections: 0,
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

const pairEdge = (client: string, server: string, partial: Partial<ServiceMapEdge> = {}) =>
  edge({ client, server, client_container: "", server_container: "", client_pod: "", server_pod: "", ...partial });

test("CronJobs collapse by namespace and expand without losing traffic", () => {
  const nodes = [
    node("a/one", { namespace: "a", workload_kind: "CronJob", connections: 3 }),
    node("a/two", { namespace: "a", workload_kind: "CronJob", connections: 4 }),
    node("b/one", { namespace: "b", workload_kind: "CronJob" }),
    node("a/api", { namespace: "a", workload_kind: "Deployment" }),
  ];
  const edges = [
    pairEdge("a/one", "a/api", { connections: 3 }),
    pairEdge("a/two", "a/api", { connections: 4 }),
    pairEdge("a/one", "a/two", { connections: 2 }),
  ];
  const grouped = groupCronJobs(nodes, edges, new Set());
  expect(grouped.nodes.map((n) => n.id).sort()).toEqual(["#cronjobs/a", "a/api", "b/one"]);
  expect(grouped.nodes.find((n) => n.id === "#cronjobs/a")?.connections).toBe(7);
  expect(grouped.membership.get("a/two")).toBe("#cronjobs/a");
  expect(visibleMap(grouped.nodes, grouped.edges).edges[0].connections).toBe(7);
  const expanded = groupCronJobs(nodes, edges, new Set(["#cronjobs/a"]));
  expect(expanded.nodes).toEqual(nodes);
  expect(expanded.edges).toEqual(edges);
});

test("parallel edges weight mean RTT by rtt_samples, not connections", () => {
  const merged = mergeParallelEdges([
    edge({ connections: 10, rtt_us: 1000, rtt_samples: 1, protocol: "http" }),
    edge({ connections: 1000, rtt_us: 200, rtt_samples: 3, protocol: "tcp" }),
  ]);

  expect(merged).toHaveLength(1);
  expect(merged[0].connections).toBe(1010);
  // (1000*1 + 200*3) / 4 = 400. Weighting by connections would give ~208.
  expect(merged[0].rtt_us).toBe(400);
  expect(merged[0].rtt_samples).toBe(4);
  // The busier protocol still names the merged line.
  expect(merged[0].protocol).toBe("tcp");
});

test("edges without RTT samples do not contribute to the mean", () => {
  const merged = mergeParallelEdges([
    edge({ connections: 10, rtt_us: 100, rtt_samples: 2 }),
    edge({ connections: 500, rtt_us: 9999, rtt_samples: 0 }),
  ]);

  expect(merged).toHaveLength(1);
  expect(merged[0].connections).toBe(510);
  expect(merged[0].rtt_us).toBe(100);
  expect(merged[0].rtt_samples).toBe(2);
});

test("edges with no samples report zero RTT and zero samples", () => {
  const merged = mergeParallelEdges([
    edge({ connections: 2, rtt_us: 123, rtt_samples: 0 }),
    edge({ connections: 3, rtt_us: 456, rtt_samples: 0 }),
  ]);

  expect(merged).toHaveLength(1);
  expect(merged[0].rtt_us).toBe(0);
  expect(merged[0].rtt_samples).toBe(0);
});

test("the drawing keeps only endpoints of positive edges", () => {
  const nodes = [
    node("client", { connections: 5 }),
    node("server", { connections: 8 }),
    node("callee", { connections: 5 }),
    node("cpu-only", { connections: 0, cpu_ns: 9e9, pods: 5, ready: 5 }),
    node("idle", { connections: 0 }),
    node("external", { kind: "external", connections: 1 }),
  ];
  const result = visibleMap(nodes, [
    pairEdge("client", "server", { connections: 2 }),
    pairEdge("client", "callee", { connections: 2, tx_bytes: 1 }),
    pairEdge("cpu-only", "client", { connections: 3 }),
    pairEdge("callee", "server", { connections: 3 }),
    pairEdge("client", "idle", { connections: 2 }),
    pairEdge("assigned", "server", { client_pod: "gone" }),
    pairEdge("client", "external", { connections: 0, tx_bytes: 20 }),
    pairEdge("callee", "callee", { connections: 2 }),
  ]);
  expect(result.nodes.map((item) => item.id)).toEqual([
    "client",
    "server",
    "callee",
    "cpu-only",
    "idle",
    "external",
  ]);
  expect(result.edges.map((item) => [item.client, item.server])).toEqual([
    ["client", "server"],
    ["client", "callee"],
    ["cpu-only", "client"],
    ["callee", "server"],
    ["client", "idle"],
    ["client", "external"],
  ]);
  expect(visibleMap(nodes, [pairEdge("client", "idle")])).toEqual({ nodes: [], edges: [] });
  expect(visibleMap(nodes, [pairEdge("client", "idle", { connections: 2 })])).toEqual({
    nodes: [nodes[0], nodes[4]],
    edges: [pairEdge("client", "idle", { connections: 2 })],
  });
});

test("observed byte traffic draws a link even without a new connection or node counter", () => {
  const nodes = [
    node("a", { connections: 0 }),
    node("b", { connections: 0, tx_bytes: 0, rx_bytes: 0 }),
    node("orphan", { connections: 0, cpu_ns: 5e9 }),
  ];
  const result = visibleMap(nodes, [
    pairEdge("a", "b", { connections: 0, tx_bytes: 10, rx_bytes: 10 }),
    pairEdge("a", "orphan", { connections: 0, tx_bytes: 0, rx_bytes: 0 }),
  ]);
  expect(result.nodes.map((item) => item.id)).toEqual(["a", "b"]);
  expect(result.edges).toHaveLength(1);
  expect(result.edges[0]).toMatchObject({ connections: 0, tx_bytes: 10, rx_bytes: 10 });
});

test("traffic without a resolved endpoint pair does not create a link", () => {
  const nodes = [node("a"), node("b")];
  for (const hidden of [
    pairEdge("a", "b"),
    pairEdge("a", "b", { connections: 0, tx_bytes: 0, rx_bytes: 0, retransmits: 3 }),
    pairEdge("unknown", "a", { connections: 1 }),
    pairEdge("a", "missing", { connections: 1 }),
    pairEdge("a", "a", { connections: 1 }),
  ]) {
    expect(visibleMap(nodes, [hidden]).edges).toEqual([]);
  }
  // Missing container metadata is not a reason to hide an observed workload
  // hop; the neighbourhood falls back to the card header for its endpoint.
  expect(mergeParallelEdges([edge({ connections: 2, tx_bytes: 16 })]).length).toBe(1);
  expect(
    visibleMap(nodes, [
      pairEdge("a", "b", { connections: 20, client_container: "missing", server_container: "missing" }),
    ]).edges,
  ).toHaveLength(1);
});

test("CronJob pods stay folded into their CronJob by default", () => {
  const nodes = [
    node("shop/every-minute", {
      workload: "every-minute",
      workload_kind: "CronJob",
      pods: 2,
      ready: 2,
      instances: [
        { name: "every-minute-29001-a", uid: "u1", ready: true },
        { name: "every-minute-29002-b", uid: "u2", ready: true },
      ],
    }),
    node("shop/api"),
  ];
  const edges = [pairEdge("shop/every-minute", "shop/api", { connections: 3, client_pod: "u2" })];
  const result = expandCronJobPods(nodes, edges, false);
  expect(result.nodes).toEqual(nodes);
  expect(result.edges).toEqual(edges);
});

test("expanding CronJobs draws each pod and re-points attributed edges", () => {
  const cronjob = node("shop/every-minute", {
    namespace: "shop",
    workload: "every-minute",
    service: "every-minute",
    workload_kind: "CronJob",
    pods: 2,
    ready: 1,
    connections: 7,
    instances: [
      { name: "every-minute-29001-a", uid: "u1", ready: true },
      { name: "every-minute-29002-b", uid: "u2", ready: false },
    ],
    containers: ["app"],
  });
  const api = node("shop/api", { workload: "api", workload_kind: "Deployment" });
  const db = node("shop/db", { workload: "db", workload_kind: "StatefulSet" });
  const edges = [
    pairEdge("shop/every-minute", "shop/api", {
      connections: 3,
      client_pod: "u1",
      server_pod: "ub",
    }),
    pairEdge("shop/db", "shop/every-minute", {
      connections: 2,
      client_pod: "ud",
      server_pod: "u2",
    }),
    // No pod attribution: the edge must stay on the CronJob aggregate.
    pairEdge("shop/api", "shop/every-minute", { connections: 1 }),
  ];
  const result = expandCronJobPods([cronjob, api, db], edges, true);
  const ids = result.nodes.map((item) => item.id);
  expect(ids).toContain("shop/api");
  expect(ids).toContain("shop/db");
  expect(ids).toContain("shop/every-minute");
  const pods = result.nodes.filter((item) => item.workload_kind === "Pod");
  expect(pods.map((item) => item.workload)).toEqual(["every-minute-29001-a", "every-minute-29002-b"]);
  expect(pods.map((item) => item.ready)).toEqual([1, 0]);
  expect(pods[0].connections).toBe(0);
  // Long-lived workloads are never split.
  expect(result.nodes.some((item) => item.workload === "api" && item.id !== "shop/api")).toBe(false);

  const clientPod = pods[0].id;
  const serverPod = pods[1].id;
  expect(result.edges).toContainEqual(
    expect.objectContaining({ client: clientPod, server: "shop/api", connections: 3 }),
  );
  expect(result.edges).toContainEqual(
    expect.objectContaining({ client: "shop/db", server: serverPod, connections: 2 }),
  );
  expect(result.edges).toContainEqual(
    expect.objectContaining({ client: "shop/api", server: "shop/every-minute", connections: 1 }),
  );
});

test("a fully attributed CronJob disappears once its pods are drawn", () => {
  const cronjob = node("shop/every-minute", {
    workload: "every-minute",
    workload_kind: "CronJob",
    instances: [{ name: "every-minute-29001-a", uid: "u1", ready: true }],
  });
  const api = node("shop/api");
  const result = expandCronJobPods(
    [cronjob, api],
    [pairEdge("shop/every-minute", "shop/api", { connections: 4, client_pod: "u1" })],
    true,
  );
  expect(result.nodes.map((item) => item.id)).not.toContain("shop/every-minute");
  expect(result.edges[0].client).toBe(`${cronjob.id}#pod/u1`);
});
