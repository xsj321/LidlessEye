import { test, expect } from "@playwright/test";
import { buildTopology } from "./adapter";
import { diffTopology } from "./diff";
import { applyWireMetrics } from "./metrics";
import { projectMain, projectNeighbor } from "./projections";
import type { ServiceMapEdge, ServiceMapNode, ServiceMapPayload } from "@/lib/types";

/**
 * Measured cost of the canonical layer at the size the brief targets
 * (10 000 workloads / 50 000 edges). Gated because the full run is far too
 * slow for the ordinary unit suite; `BR_TOPOLOGY_BENCH=1` enables it.
 */

function workloadNode(index: number): ServiceMapNode {
  const id = `shop/w${index}`;
  return {
    id,
    namespace: "shop",
    workload: `w${index}`,
    service: `w${index}`,
    kind: "workload",
    node: `node-${index % 40}`,
    connections: 10 + (index % 7),
    retransmits: index % 3,
    pods: 2,
    ready: 2,
    instances: [
      { name: `${id}-a`, uid: `uid-${index}-a`, node: `node-${index % 40}`, ready: true, phase: "Running" },
      { name: `${id}-b`, uid: `uid-${index}-b`, node: `node-${index % 40}`, ready: true, phase: "Running" },
    ],
    containers: ["app"],
  } as ServiceMapNode;
}

function payload(workloads: number, edges: number, seed = 7): ServiceMapPayload {
  const nodes: ServiceMapNode[] = [];
  for (let i = 0; i < workloads; i++) nodes.push(workloadNode(i));
  const list: ServiceMapEdge[] = [];
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state;
  };
  for (let i = 0; i < edges; i++) {
    const client = `shop/w${next() % workloads}`;
    const server = `shop/w${next() % workloads}`;
    list.push({
      client,
      server,
      protocol: i % 5 === 0 ? "dns" : "tcp",
      client_container: "app",
      server_container: "app",
      client_pod: "",
      server_pod: "",
      connections: 1 + (i % 30),
      retransmits: i % 11 === 0 ? 2 : 0,
      tx_bytes: 1000 + i,
      rx_bytes: 900 + i,
      rtt_us: 200,
      rtt_samples: 4,
    } as ServiceMapEdge);
  }
  return { from_ns: 0, until_ns: 1, nodes, edges: list };
}

test.describe("canonical layer benchmarks", () => {
  test.skip(!process.env.BR_TOPOLOGY_BENCH, "set BR_TOPOLOGY_BENCH=1 to run");
  test("10k workloads / 50k edges", () => {
    const input = payload(10_000, 50_000);
    const t0 = performance.now();
    const topology = buildTopology(input, 1);
    const t1 = performance.now();
    const main = projectMain(topology);
    const t2 = performance.now();
    // Neighbour of a busy node: pick the workload with the most hops.
    const busy = [...topology.nodes.values()]
      .filter((node) => node.type === "workload")
      .sort(
        (a, b) =>
          (topology.outgoingByNode.get(b.id)?.size ?? 0) -
          (topology.outgoingByNode.get(a.id)?.size ?? 0),
      )[0];
    const neighbour = projectNeighbor(topology, busy.id);
    const t3 = performance.now();
    const next = payload(10_000, 50_000, 11);
    const t4 = performance.now();
    const updated = buildTopology(next, 2);
    const t5 = performance.now();
    const diff = diffTopology(topology, updated);
    const t6 = performance.now();

    // Same structure, new counters: the refresh path the store takes.
    const metricsOnly = payload(10_000, 50_000);
    for (const edge of metricsOnly.edges) {
      edge.connections = (edge.connections ?? 0) + 42;
    }
    const t7 = performance.now();
    const applied = applyWireMetrics(topology, metricsOnly);
    const t8 = performance.now();

    const result = {
      nodes: topology.nodes.size,
      edges: topology.edges.size,
      mainNodes: main.nodes.length,
      mainEdges: main.edges.length,
      neighbourEdges: neighbour?.edges.length ?? null,
      diff: {
        addedNodes: diff.structural.addedNodes.length,
        removedNodes: diff.structural.removedNodes.length,
        metricEdges: diff.metric.edges.length,
      },
      ms: {
        build: +(t1 - t0).toFixed(1),
        projectMain: +(t2 - t1).toFixed(1),
        projectNeighbour: +(t3 - t2).toFixed(1),
        rebuild: +(t5 - t4).toFixed(1),
        diff: +(t6 - t5).toFixed(1),
        metricRefresh: +(t8 - t7).toFixed(1),
      },
      metricRefreshHit: applied !== null,
    };
    console.log("BENCH_TOPOLOGY " + JSON.stringify(result));

    expect(topology.nodes.size).toBeGreaterThan(10_000);
    expect(main.edges.length).toBeGreaterThan(0);
    expect(applied).not.toBeNull();
    expect(result.ms.build).toBeLessThan(20_000);
  });
});
