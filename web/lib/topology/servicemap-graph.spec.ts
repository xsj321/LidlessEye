import { expect, test } from "@playwright/test";

import type { ServiceMapEdge } from "../types";
import { mergeParallelEdges } from "../servicemap-graph";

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
