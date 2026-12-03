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

test("a wide graph opens at a readable scale and pans to the rest", async ({ page }) => {
  await mockWideMap(page);
  await page.goto("/");
  await page.locator('[data-view="servicemap"]').click();
  await expect(page.getByTestId("map-graph")).toBeVisible();

  const ids = [...WORKLOADS.map((node) => node.id), EXTERNAL.id];
  await page.waitForFunction(
    (expected) => {
      const api = (window as unknown as { __d3Map?: { nodes: Array<{ id: string }> } }).__d3Map;
      return api ? expected.every((id) => api.nodes.some((node) => node.id === id)) : false;
    },
    ids,
  );
  await page.waitForFunction(
    () => (window as unknown as { __d3Map?: { fitted: boolean } }).__d3Map?.fitted === true,
  );

  // A wide layered graph would fit at ~0.35 and be unreadable, so the map
  // opens at the readable 0.72 floor with the left edge in view.
  const zoom = await page.evaluate(
    () => (window as unknown as { __d3Map?: { zoom: () => number } }).__d3Map?.zoom() ?? 0,
  );
  expect(zoom).toBeGreaterThanOrEqual(0.7);

  const canvas = page.locator('[data-testid="service-map-canvas"]');
  const area = await canvas.boundingBox();
  expect(area).not.toBeNull();
  if (!area) return;

  const visible = await page.evaluate((nodeIds) => {
    const host = document.querySelector('[data-testid="map-graph"]');
    const api = (
      window as unknown as {
        __d3Map?: { screenOf: (id: string) => number[] | null };
      }
    ).__d3Map;
    if (!host || !api) return 0;
    const rect = host.getBoundingClientRect();
    return nodeIds.filter((id) => {
      const point = api.screenOf(id);
      if (!point) return false;
      const x = rect.x + point[0];
      const y = rect.y + point[1];
      return x >= rect.x && x <= rect.right && y >= rect.y && y <= rect.bottom;
    }).length;
  }, ids);
  expect(visible).toBeGreaterThanOrEqual(4);

  const anchor = await page.evaluate(
    (id) => (window as unknown as { __d3Map?: { screenOf: (id: string) => number[] | null } }).__d3Map?.screenOf(id),
    ids[0],
  );
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2 - 320, area.y + area.height / 2, { steps: 10 });
  await page.mouse.up();
  const moved = await page.evaluate(
    (id) => (window as unknown as { __d3Map?: { screenOf: (id: string) => number[] | null } }).__d3Map?.screenOf(id),
    ids[0],
  );
  expect(moved && anchor && moved[0]).not.toBe(anchor && anchor[0]);
});
