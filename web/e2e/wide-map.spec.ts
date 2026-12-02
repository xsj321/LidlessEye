import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// ---------------------------------------------------------------------------
// A wide service map.
//
// The map used to fit only down to 72 % and let everything past the right edge
// run off-canvas: cards disappeared, and their edges still drew, so a line
// crossed the map and stopped in mid-air. The user read that as "the node is
// not displayed". The fit floor is now 32 %, and this test locks in the rule
// that every card the server returns actually lands inside the canvas.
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

  const cards = page.locator('[data-testid="map-node"]');
  await expect(cards).toHaveCount(WORKLOADS.length + 1);

  const canvas = page.locator('[data-testid="service-map-canvas"]');
  const area = await canvas.boundingBox();
  expect(area).not.toBeNull();
  if (!area) return;

  for (let index = 0; index < (await cards.count()); index += 1) {
    const box = await cards.nth(index).boundingBox();
    expect(box).not.toBeNull();
    if (!box) continue;
    const id = await cards.nth(index).getAttribute("data-node");

    // A pixel of slack for the border, and for the zoom control's rounding.
    expect(box.x, `left edge of ${id}`).toBeGreaterThanOrEqual(area.x - 1);
    expect(box.y, `top edge of ${id}`).toBeGreaterThanOrEqual(area.y - 1);
    expect(box.x + box.width, `right edge of ${id}`).toBeLessThanOrEqual(area.x + area.width + 1);
    expect(box.y + box.height, `bottom edge of ${id}`).toBeLessThanOrEqual(area.y + area.height + 1);
  }
});
