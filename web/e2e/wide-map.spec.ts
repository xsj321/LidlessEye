import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// ---------------------------------------------------------------------------
// A wide service map.
//
// The hand-rolled map used to clamp the fit at 72 % and let everything past the
// right edge run off-canvas: cards disappeared, and their edges still drew, so a
// line crossed the map and stopped in mid-air. The G6 renderer fits without a
// floor, and this test locks in the rule that every card the server returns
// lands inside the canvas.
// ---------------------------------------------------------------------------

const WORKLOADS = Array.from({ length: 10 }, (_, index) => ({
  id: `shop/production-payment-service-${String(index).padStart(2, "0")}`,
  namespace: "shop",
  workload: `production-payment-service-${String(index).padStart(2, "0")}`,
  kind: "workload" as const,
  pods: 1,
  ready: 1,
  connections: 5 + index,
  cpu_ns: 1_000_000,
  runtime: "go",
}));

const EXTERNAL = {
  id: "203.0.113.7",
  kind: "external" as const,
  connections: 6,
};

const WIDE_MAP = {
  from_ns: 1_000_000_000_000,
  until_ns: 1_003_600_000_000_000,
  nodes: [...WORKLOADS, EXTERNAL],
  edges: [
    ...WORKLOADS.slice(1).map((node, index) => ({
      client: WORKLOADS[index].id,
      server: node.id,
      protocol: "tcp",
      connections: 4,
      tx_bytes: 1_000,
      rx_bytes: 2_000,
    })),
    {
      client: WORKLOADS[0].id,
      server: EXTERNAL.id,
      protocol: "io",
      connections: 6,
      tx_bytes: 1_000,
      rx_bytes: 900,
    },
  ],
};

async function mockWideMap(page: Page) {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, "");
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/servicemap") return json(WIDE_MAP);
    if (path === "/health") return json({ status: "ok", version: "0.0.0" });
    if (path === "/version") return json({ name: "lidlesseye", version: "0.0.0" });
    if (path === "/stats") return json({});
    if (path === "/tenants") return json({ tenants: [{ name: "default", limits: null }] });
    return json({});
  });
}

test("a wide graph keeps every card inside the canvas", async ({ page }) => {
  await mockWideMap(page);
  await page.goto("/");
  await page.locator('[data-view="servicemap"]').click();
  await expect(page.getByTestId("map-graph")).toBeVisible();

  const ids = [...WORKLOADS.map((node) => node.id), EXTERNAL.id];
  await page.waitForFunction(
    (expected) => {
      const api = (window as unknown as { __g6Map?: { nodes: Array<{ id: string }> } }).__g6Map;
      return api ? expected.every((id) => api.nodes.some((node) => node.id === id)) : false;
    },
    ids,
  );

  const canvas = page.locator('[data-testid="service-map-canvas"]');
  const area = await canvas.boundingBox();
  expect(area).not.toBeNull();
  if (!area) return;

  // The fit runs after a short settle; positions read before it lands are the
  // pre-fit ones.
  await page.waitForFunction(
    () => (window as unknown as { __g6Map?: { fitted: boolean } }).__g6Map?.fitted === true,
  );

  // Every node is inside the canvas after fitView; a node's card is centred on
  // its graph position, so the centre plus the card half-size must fit too.
  const points = await page.evaluate((nodeIds) => {
    const host = document.querySelector('[data-testid="map-graph"]');
    const api = (
      window as unknown as {
        __g6Map?: {
          screenOf: (id: string) => unknown;
          graph: { getZoom: () => number };
        };
      }
    ).__g6Map;
    if (!host || !api) return [];
    const rect = host.getBoundingClientRect();
    const zoom = api.graph.getZoom();
    return nodeIds.map((id) => {
      const raw = api.screenOf(id) as number[] | { x: number; y: number };
      const x = Array.isArray(raw) ? raw[0] : raw.x;
      const y = Array.isArray(raw) ? raw[1] : raw.y;
      return { id, x: rect.x + x, y: rect.y + y, halfWidth: (232 * zoom) / 2, halfHeight: (80 * zoom) / 2 };
    });
  }, ids);

  expect(points).toHaveLength(ids.length);
  for (const point of points) {
    // A few pixels of slack for the border and the half-size estimate.
    expect(point.x - point.halfWidth, `left edge of ${point.id}`).toBeGreaterThanOrEqual(area.x - 4);
    expect(point.y - point.halfHeight, `top edge of ${point.id}`).toBeGreaterThanOrEqual(area.y - 4);
    expect(point.x + point.halfWidth, `right edge of ${point.id}`).toBeLessThanOrEqual(area.x + area.width + 4);
    expect(point.y + point.halfHeight, `bottom edge of ${point.id}`).toBeLessThanOrEqual(area.y + area.height + 4);
  }
});
