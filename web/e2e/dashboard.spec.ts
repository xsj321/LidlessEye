import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

// ---------------------------------------------------------------------------
// Fixtures
//
// One small graph: a Go workload (`shop/a`), a ClusterIP in front of it, a
// second Go workload that only talks to `a`, and an external destination. The
// edges are chosen so a focused lens has a peer-to-peer edge it must *not*
// draw (`shop/c` → `shop/b`): that curve was the line that used to end in the
// middle of the canvas.
// ---------------------------------------------------------------------------

const NODE_A = {
  id: "shop/a",
  namespace: "shop",
  workload: "a",
  kind: "workload" as const,
  pods: 2,
  ready: 2,
  connections: 27,
  cpu_ns: 2_000_000_000,
  runtime: "go",
  containers: ["app", "istio-proxy"],
  instances: [
    { name: "a-7d9-1", uid: "uid-a-1", node: "n1", ready: true },
    { name: "a-7d9-2", uid: "uid-a-2", node: "n2", ready: true },
  ],
};

const NODE_B = {
  id: "shop/b",
  namespace: "shop",
  service: "b",
  kind: "service" as const,
  pods: 0,
  ready: 0,
  connections: 22,
};

const NODE_C = {
  id: "shop/c",
  namespace: "shop",
  workload: "c",
  kind: "workload" as const,
  pods: 1,
  ready: 1,
  connections: 6,
  runtime: "go",
  containers: ["app"],
  instances: [{ name: "c-1", uid: "uid-c-1", node: "n1", ready: true }],
};

const NODE_EXT = {
  id: "192.0.2.10",
  kind: "external" as const,
  connections: 3,
};

const SERVICE_MAP = {
  from_ns: 1_000_000_000_000,
  until_ns: 1_003_600_000_000_000,
  nodes: [NODE_A, NODE_B, NODE_C, NODE_EXT],
  edges: [
    {
      client: "shop/a",
      server: "shop/b",
      protocol: "http",
      client_container: "app",
      server_container: "app",
      client_pod: "uid-a-1",
      connections: 20,
      retransmits: 1,
      tx_bytes: 12_000,
      rx_bytes: 48_000,
      rtt_us: 900,
    },
    {
      client: "shop/c",
      server: "shop/a",
      protocol: "tcp",
      client_container: "app",
      server_container: "app",
      client_pod: "uid-c-1",
      server_pod: "uid-a-2",
      connections: 4,
      tx_bytes: 2_000,
      rx_bytes: 3_000,
    },
    // The edge the focus lens must drop.
    {
      client: "shop/c",
      server: "shop/b",
      protocol: "tcp",
      connections: 2,
      tx_bytes: 500,
      rx_bytes: 500,
    },
    {
      client: "shop/a",
      server: "192.0.2.10",
      protocol: "io",
      client_pod: "uid-a-1",
      connections: 3,
      tx_bytes: 700,
      rx_bytes: 100,
    },
  ],
};

const SQL_INSIGHTS = {
  from_ns: 1_000_000_000_000,
  until_ns: 1_000_900_000_000_000,
  step_ns: 15_000_000_000,
  summary: { statements: 2, calls: 120, calls_per_sec: 0.13, clients: 2, servers: 1 },
  hot: [
    {
      fingerprint: "select * from orders where id = ?",
      sql: "SELECT * FROM orders WHERE id = ?",
      protocol: "mysql",
      calls: 90,
      share: 0.75,
      rate: 0.1,
      clients: 2,
      servers: 1,
      last_ns: 1_000_900_000_000_000,
      series: [
        { at_ns: 1_000_000_000_000, calls: 30 },
        { at_ns: 1_000_300_000_000_000, calls: 60 },
      ],
    },
    {
      fingerprint: "update inventory set stock = ? where sku = ?",
      sql: "UPDATE inventory SET stock = ? WHERE sku = ?",
      protocol: "postgres",
      calls: 30,
      share: 0.25,
      rate: 0.03,
      clients: 1,
      servers: 1,
      last_ns: 1_000_800_000_000_000,
      series: [{ at_ns: 1_000_000_000_000, calls: 30 }],
    },
  ],
  recent: [
    {
      bucket_ns: 1_000_900_000_000_000,
      fingerprint: "select * from orders where id = ?",
      sql: "SELECT * FROM orders WHERE id = 7",
      protocol: "mysql",
      client: "shop/a",
      server: "shop/b",
      client_container: "app",
      server_container: "app",
      client_pod: "uid-1",
      server_pod: "uid-9",
      calls: 4,
    },
    {
      bucket_ns: 1_000_860_000_000_000,
      fingerprint: "update inventory set stock = ? where sku = ?",
      sql: "UPDATE inventory SET stock = 3 WHERE sku = 'a1'",
      protocol: "postgres",
      client: "shop/a",
      server: "shop/c",
      client_container: "app",
      server_container: "app",
      client_pod: "uid-1",
      server_pod: "uid-7",
      calls: 1,
    },
  ],
  buckets: [
    { at_ns: 1_000_000_000_000, calls: 40, statements: 2 },
    { at_ns: 1_000_300_000_000_000, calls: 80, statements: 2 },
  ],
  stack: [
    {
      fingerprint: "select * from orders where id = ?",
      sql: "SELECT * FROM orders WHERE id = ?",
      protocol: "mysql",
      points: [
        { at_ns: 1_000_000_000_000, calls: 30 },
        { at_ns: 1_000_300_000_000_000, calls: 60 },
      ],
      endpoints: [
        {
          client: "shop/a",
          server: "shop/b",
          client_container: "app",
          server_container: "app",
          client_pod: "uid-1",
          server_pod: "uid-9",
          calls: 90,
        },
      ],
    },
    {
      fingerprint: "update inventory set stock = ? where sku = ?",
      sql: "UPDATE inventory SET stock = ? WHERE sku = ?",
      protocol: "postgres",
      points: [{ at_ns: 1_000_000_000_000, calls: 30 }],
      endpoints: [
        {
          client: "shop/a",
          server: "shop/c",
          client_container: "app",
          server_container: "app",
          client_pod: "uid-1",
          server_pod: "uid-7",
          calls: 30,
        },
      ],
    },
  ],
  stack_other: [],
  facets: {
    protocols: ["mysql", "postgres"],
    clients: ["shop/a"],
    servers: ["shop/b", "shop/c"],
  },
};

const COVERAGE = {
  tenant: "default",
  from_ns: 1_000_000_000_000,
  until_ns: 1_003_600_000_000_000,
  enabled_workloads: [] as string[],
  workloads: [
    {
      workload: "shop/a",
      enabled: false,
      requested_alloc_bytes: 4_194_304,
      inuse_bytes: 1_048_576,
      runtime: "go",
      batches: 3,
      sampling_interval: 524_288,
      sampling_label: "poisson-1/64",
      reader: "go_heap",
      first_seen_ns: 1_000_000_000_000,
      last_seen_ns: 1_003_500_000_000_000,
      coverage: {
        detected: 4,
        attached: 4,
        uncovered: 0,
        skipped: {},
        memory_bytes: 268_435_456,
        process_count: 4,
        process_rss_bytes: 134_217_728,
        process_pss_bytes: 120_000_000,
        at_ns: 1_003_500_000_000_000,
      },
    },
  ],
};

const FLAMEGRAPH = {
  names: ["root", "main", "work"],
  levels: [-1, 0, 0],
  values: [5, 3, 2],
  total: 5,
  unit: "nanoseconds",
};

type Captured = { method: string; path: string; body: unknown; query: string };

/**
 * Answer every dashboard API call from the fixtures above.
 *
 * A catch-all is deliberate: the page boots with `/version`, `/stats`,
 * `/tenants`, and each view adds its own requests. Anything not listed returns
 * an empty object, and a missing key then shows up as a visible empty state
 * instead of a network error banner that would fail every test for the wrong
 * reason.
 */
async function mockApi(page: Page, captured: Captured[] = []): Promise<Captured[]> {
  await page.route("**/api/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = request.method();
    const body = request.postData() ? JSON.parse(request.postData() as string) : null;
    captured.push({ method, path, body, query: url.search });

    const json = (payload: unknown) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(payload),
      });

    if (method === "PUT" && path === "/profiling/directives") {
      const enabled = Array.isArray(body?.workloads)
        ? body.workloads
        : body?.enabled
          ? [String(body.workload)]
          : [];
      return json({
        workloads: enabled,
        directives: enabled.map((workload: string) => ({ workload, kind: "go_heap" })),
      });
    }

    switch (path) {
      case "/health":
        return json({ status: "ok" });
      case "/version":
        return json({ version: "0.4.39-e2e" });
      case "/stats":
        return json({
          version: "0.4.39-e2e",
          uptime_seconds: 60,
          store: {
            batch_count: 4,
            total_bytes: 4096,
            earliest_ns: 1_000_000_000_000,
            latest_ns: 1_003_600_000_000_000,
          },
        });
      case "/tenants":
        return json({ tenants: [{ id: "default" }] });
      case "/capabilities":
        return json({
          capabilities: [
            {
              workload: "shop/a",
              reader: "go_heap",
              state: "active",
              pods_active: 2,
              pods_reported: 2,
              detected: 4,
              attached: 4,
            },
          ],
        });
      case "/profiling/directives":
        return json({ workloads: [], directives: [] });
      case "/servicemap":
        return json(SERVICE_MAP);
      case "/sql":
        return json(SQL_INSIGHTS);
      case "/servicemap/history": {
        // One answer per node: the panel asks for the neighbours too, and a
        // daemonset-style workload must come back with every pod.
        const requested = url.searchParams.get("node") || "shop/a";
        const which: Record<string, unknown> =
          requested === "shop/c" ? NODE_C : requested === "shop/b" ? NODE_B : NODE_A;
        return json({
          node: requested,
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          step_ns: 15_000_000_000,
          points: [
            { bucket_ns: SERVICE_MAP.from_ns, rx_bytes: 1000, tx_bytes: 500, pods: 2, ready: 2 },
            { bucket_ns: SERVICE_MAP.from_ns + 15_000_000_000, rx_bytes: 2000, tx_bytes: 900, pods: 2, ready: 2 },
          ],
          edges: [{ bucket_ns: SERVICE_MAP.from_ns, connections: 3, rtt_us: 800, rtt_samples: 3 }],
          instances: which.instances ?? [],
          containers: which.containers ?? [],
          runtime: which.runtime ?? null,
        });
      }
      case "/series":
        return json({
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          series: [
            {
              service_name: "shop/a",
              profile_type: "cpu",
              labels: { node: "desk-worker-1", k8s_namespace: "shop" },
              total_value: 5,
              batch_count: 1,
              start_ns: SERVICE_MAP.from_ns,
              end_ns: SERVICE_MAP.until_ns,
            },
            {
              service_name: "shop/c",
              profile_type: "cpu",
              labels: { node: "desk-worker-2", k8s_namespace: "shop" },
              total_value: 5,
              batch_count: 1,
              start_ns: SERVICE_MAP.from_ns,
              end_ns: SERVICE_MAP.until_ns - 600_000_000_000,
            },
          ],
        });
      case "/servicemap/histogram":
        return json({
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          step_ns: 60_000_000_000,
          metric: "connections",
          points: [1, 2, 4, 3, 2, 1, 0, 2, 5, 4],
        });
      case "/profile_types":
        return json({
          profile_types: [
            { name: "cpu", unit: "nanoseconds", total_value: 5, batch_count: 1 },
            { name: "alloc_space", unit: "bytes", total_value: 4096, batch_count: 1 },
            { name: "inuse_space", unit: "bytes", total_value: 1024, batch_count: 1 },
          ],
        });
      case "/timeseries":
        return json({
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          step_ns: 60_000_000_000,
          series: [{ service_name: "shop/a", points: [1, 2, 3, 2, 1] }],
        });
      case "/top":
        return json({
          items: [{ name: "main.main", module: "shop/a", self_value: 3 }],
          unit: "nanoseconds",
          total_value: 5,
        });
      case "/flamegraph":
        return json(FLAMEGRAPH);
      case "/memory/coverage":
        return json(COVERAGE);
      case "/memory/processes":
        return json({
          workload: "shop/a",
          pods: 1,
          omitted: 0,
          processes: [{ pid: 42, comm: "a", rss_bytes: 32_000_000 }],
        });
      default:
        return json({});
    }
  });
  return captured;
}

async function openMap(page: Page, nodeId: string) {
  await page.goto("/");
  await page.locator('[data-view="servicemap"]').click();
  const card = page.locator(`[data-testid="map-node"][data-node="${nodeId}"]`);
  await expect(card).toBeVisible();
  await card.click();
  const panel = page.locator('[data-testid="map-panel"]');
  await expect(panel).toHaveAttribute("data-state", "open");
  return panel;
}

test.describe("service map sheet", () => {
  test("opens as a bottom sheet and the neighbourhood can be folded", async ({ page }) => {
    await mockApi(page);
    const panel = await openMap(page, "shop/a");

    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    // The sheet slides up; wait until the finite transition has settled before
    // measuring, otherwise the box is still part-way down the screen.
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="map-panel"]');
      if (!el) return false;
      return Math.abs(el.getBoundingClientRect().bottom - (window.innerHeight - parseFloat(getComputedStyle(el).bottom))) < 1;
    });
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    if (!box || !viewport) return;

    // The rounded sheet is inset by the shared shell gutter.
    const gutter = await panel.evaluate((el) => parseFloat(getComputedStyle(el).bottom));
    expect(gutter).toBeGreaterThan(0);
    expect(Math.abs(box.x - gutter)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.width - (viewport.width - 2 * gutter))).toBeLessThanOrEqual(2);
    expect(Math.abs(box.y + box.height - (viewport.height - gutter))).toBeLessThanOrEqual(2);
    expect(box.height / viewport.height).toBeGreaterThan(0.4);
    expect(box.height / viewport.height).toBeLessThan(0.8);

    // Drag handle and side-by-side panes.
    await expect(page.locator('[data-testid="map-panel-resize"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-neighborhood"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-split-resize"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-tab-profiling"]')).toBeVisible();

    // Fold and restore. The collapsed rail sits at the far left of the sheet,
    // where it is the first thing the reader sees on the way back into the
    // neighbourhood.
    await page.locator('[data-testid="map-neighborhood-toggle"]').click();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toHaveCount(0);
    const rail = await page.locator('[data-testid="map-neighborhood-toggle"]').boundingBox();
    expect(rail).not.toBeNull();
    if (rail) expect(Math.abs(rail.x - box.x)).toBeLessThanOrEqual(1);
    await page.locator('[data-testid="map-neighborhood-toggle"]').click();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toBeVisible();
  });

  test("the divider between the neighbourhood and the tabs follows the pointer", async ({
    page,
  }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="map-panel"]');
      return el ? Math.abs(el.getBoundingClientRect().bottom - (window.innerHeight - parseFloat(getComputedStyle(el).bottom))) < 1 : false;
    });

    const pane = page.locator('[data-testid="map-neighborhood-pane"]');
    const handle = page.locator('[data-testid="map-split-resize"]');
    const before = await pane.boundingBox();
    const grip = await handle.boundingBox();
    expect(before).not.toBeNull();
    expect(grip).not.toBeNull();
    if (!before || !grip) return;

    const y = grip.y + grip.height / 2;
    const x = grip.x + grip.width / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 96, y, { steps: 8 });
    await expect
      .poll(async () => (await pane.boundingBox())?.width ?? 0)
      .toBeGreaterThan(before.width + 90);
    const dragged = await pane.boundingBox();
    expect(dragged).not.toBeNull();
    if (!dragged) return;
    // The pane edge must track the pointer 1:1, not scale with the pane's own
    // (initially one third of the sheet) width.
    expect(Math.abs(dragged.width - (before.width + 96))).toBeLessThanOrEqual(2);

    await page.mouse.move(x + 96 - 48, y, { steps: 4 });
    await expect
      .poll(async () => {
        const box = await pane.boundingBox();
        return box ? Math.abs(box.width - (dragged.width - 48)) : 999;
      })
      .toBeLessThanOrEqual(2);
    await page.mouse.up();
  });

  test("focus keeps only the edges that touch the selected node", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    const edges = page.locator('[data-testid="map-edges"] path[data-from]');
    await expect(edges).toHaveCount(4);

    await page.locator('[data-testid="map-focus"]').click();

    // `a → b`, `c → a`, and `a → external` remain; the peer-to-peer `c → b`
    // must be gone.
    await expect(edges).toHaveCount(3);
    await expect(
      page.locator('[data-testid="map-edges"] path[data-from="shop/c"][data-to="shop/b"]'),
    ).toHaveCount(0);
  });

  test("a neighbourhood shows only Pod replicas with traffic", async ({ page }) => {
    await mockApi(page);
    await page.route(/\/api\/v1\/servicemap\/history\?/, (route) => {
      const requested = new URL(route.request().url()).searchParams.get("node");
      const node = requested === NODE_A.id ? NODE_A : requested === NODE_C.id ? NODE_C : null;
      if (!node) return route.fallback();
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          node: requested,
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          step_ns: 15_000_000_000,
          points: [],
          edges: [],
          instances: [
            ...node.instances,
            { name: `${node.workload}-idle`, uid: `uid-${node.workload}-idle`, node: "n3", ready: true },
          ],
          containers: node.containers,
          runtime: node.runtime,
        }),
      });
    });
    await openMap(page, "shop/a");
    await expect(page.locator('[data-testid="map-neighborhood-self"][data-pod-uid]')).toHaveCount(2);
    await expect(page.locator('article[data-pod-uid="uid-c-1"]')).toBeAttached();
    await expect(page.locator('article[data-pod-uid="uid-a-idle"], article[data-pod-uid="uid-c-idle"]')).toHaveCount(0);
  });

  test("a node with no edges is left out of the drawing", async ({ page }) => {
    await mockApi(page);
    const orphan = {
      id: "orphan/lone",
      namespace: "orphan",
      workload: "lone",
      kind: "workload" as const,
      pods: 0,
      ready: 0,
      connections: 0,
    };
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          nodes: [...SERVICE_MAP.nodes, orphan],
        }),
      }),
    );
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();

    await expect(
      page.locator('[data-testid="map-node"][data-node="shop/a"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="map-node"][data-node="orphan/lone"]'),
    ).toHaveCount(0);
    // Idle inventory is not counted in the header either.
    await expect(page.locator('[data-testid="map-summary"]')).toContainText(
      "2 workloads · 1 services · 4 edges",
    );
  });

  test("the profiling tab draws a sized flamegraph", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await page.locator('[data-testid="map-tab-profiling"]').click();

    // The profile selector must default to a real type instead of "none", and
    // it has to be clickable even when only one type exists.
    const select = page.locator('[data-testid="map-profiling-profile-type"]');
    await expect(select).toBeEnabled();
    await expect(select).toContainText("cpu");

    // Hottest functions and the flamegraph stack vertically: the flamegraph's
    // top edge is below the ranking's bottom edge.
    const ranking = page.locator('[data-testid="map-chart-top"]');
    const canvas = page.locator('[data-testid="map-profile-flamegraph"]');
    await expect(ranking).toBeVisible();
    await expect(canvas).toBeVisible();
    const rankBox = await ranking.boundingBox();
    const canvasBox = await canvas.boundingBox();
    expect(rankBox).not.toBeNull();
    expect(canvasBox).not.toBeNull();
    if (!rankBox || !canvasBox) return;
    expect(canvasBox.y).toBeGreaterThanOrEqual(rankBox.y + rankBox.height - 1);
    expect(canvasBox.height).toBeGreaterThanOrEqual(240);
    // Decorative glass canvases are separate from the flamegraph renderer.
    await expect(canvas.locator("canvas.fg-canvas")).toHaveCount(1);
  });

  test("the legend spotlights one kind at a time", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    // Every edge is drawn before any spotlight is chosen.
    const edge = page.locator('[data-testid="map-edges"] path[data-from="shop/c"][data-to="shop/a"]');
    await expect(edge).toHaveCount(1);
    expect(Number(await edge.getAttribute("stroke-opacity"))).toBeGreaterThan(0.5);

    const external = page.locator('[data-testid="map-kind-external"]');
    await external.click();
    await expect(external).toHaveAttribute("aria-pressed", "true");

    // The workload-only edge steps back; the edge into the external node stays.
    expect(Number(await edge.getAttribute("stroke-opacity"))).toBeLessThan(0.2);
    const toExternal = page.locator(
      '[data-testid="map-edges"] path[data-from="shop/a"][data-to="192.0.2.10"]',
    );
    expect(Number(await toExternal.getAttribute("stroke-opacity"))).toBeGreaterThan(0.5);

    await external.click();
    await expect(external).toHaveAttribute("aria-pressed", "false");
    expect(Number(await edge.getAttribute("stroke-opacity"))).toBeGreaterThan(0.5);
  });

  test("the neighbourhood draws one card per pod", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    // `shop/a` has two replicas; each pod gets its own card (and therefore its
    // own container rows) instead of both being folded into one workload card.
    await expect(
      page.locator('[data-testid="map-neighborhood-self"][data-pod-uid]'),
    ).toHaveCount(2);
  });

  test("panning the neighbourhood moves the drawing without remounting it", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    const neighbourhood = page.locator('[data-testid="map-neighborhood"]');
    const surface = neighbourhood.locator("[data-zoom]");
    const cards = neighbourhood.locator('[data-testid="map-neighborhood-self"][data-pod-uid]');
    await expect(cards).toHaveCount(2);
    // Zoom in first: a fitted drawing has no room to move inside the clipped
    // viewport, so confine() would correctly leave it where it is.
    const initialZoom = await surface.getAttribute("data-zoom");
    await neighbourhood.locator('[data-testid="map-neighborhood-zoom-in"]').click();
    await neighbourhood.locator('[data-testid="map-neighborhood-zoom-in"]').click();
    await expect(surface).not.toHaveAttribute("data-zoom", initialZoom ?? "");
    // A stable marker on the card node: React throws away DOM nodes if a
    // refresh swaps the drawing for a spinner and back, which is the flicker
    // this test guards against.
    await cards.first().evaluate((el) => {
      (el as HTMLElement & { __stable?: boolean }).__stable = true;
    });

    const box = await surface.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    const before = await cards.first().boundingBox();
    expect(before).not.toBeNull();
    if (!before) return;

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 48, box.y + box.height / 2 + 24, {
      steps: 6,
    });
    await expect(surface).toHaveAttribute("data-map-panning", "on");
    const during = await cards.first().boundingBox();
    expect(during).not.toBeNull();
    if (!during) return;
    expect(during.x - before.x).toBeGreaterThan(20);
    expect(
      await cards.first().evaluate((el) => (el as HTMLElement & { __stable?: boolean }).__stable),
    ).toBe(true);

    await page.mouse.up();
    await expect(surface).not.toHaveAttribute("data-map-panning", "on");
    const after = await cards.first().boundingBox();
    expect(after).not.toBeNull();
    if (!after) return;
    expect(Math.abs(after.x - during.x)).toBeLessThan(1);
    expect(
      await cards.first().evaluate((el) => (el as HTMLElement & { __stable?: boolean }).__stable),
    ).toBe(true);
  });

  test("a tall caller column draws every peer, not just the first six", async ({ page }) => {
    // The old layout cut each column at six peers and pushed the rest into a
    // "+n more" line, so a busy workload's callers never got a card at all.
    // Eight extra callers push the column past the six-peer cap and past the
    // 440 px frame; all of them still have to be rendered.
    await mockApi(page);
    const extras = Array.from({ length: 8 }, (_, index) => ({
      id: `bulk/k${index}`,
      namespace: "bulk",
      workload: `k${index}`,
      kind: "workload" as const,
      pods: 0,
      ready: 0,
      connections: 10 - index,
    }));
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          nodes: [...SERVICE_MAP.nodes, ...extras],
          edges: [
            ...SERVICE_MAP.edges,
            ...extras.map((node, index) => ({
              client: node.id,
              server: "shop/a",
              protocol: "tcp",
              connections: 10 - index,
              tx_bytes: 100,
              rx_bytes: 100,
            })),
          ],
        }),
      }),
    );
    // The detail endpoint is asked for every visible card. The bulk callers have
    // no pods; without this override the catch-all fixture would hand them
    // shop/a's replicas and inflate the column.
    await page.route(/\/api\/v1\/servicemap\/history\?/, (route) => {
      const requested = new URL(route.request().url()).searchParams.get("node") ?? "";
      if (!requested.startsWith("bulk/")) return route.fallback();
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          node: requested,
          from_ns: SERVICE_MAP.from_ns,
          until_ns: SERVICE_MAP.until_ns,
          step_ns: 15_000_000_000,
          points: [],
          edges: [],
          instances: [],
          containers: [],
          runtime: null,
        }),
      });
    });
    await openMap(page, "shop/a");

    // The last caller past the old six-peer cap still has a card. Labels render
    // as heading + namespace, so pin the card's accessible name; the exact peer
    // count depends on which peers the detail fixtures give pods to.
    await expect(
      page.getByRole("button", { name: "Open the neighbourhood of k7 (caller)" }),
    ).toBeAttached();
    const peers = await page.locator('[data-testid="map-neighborhood-peer"]').count();
    // Eight bulk callers, `shop/c` (one attributed pod card), `shop/b`, and
    // the external destination. `shop/c` used to contribute a second card for
    // its unattributed edge; it no longer draws an idle replica beside the
    // pod that carried the hop.
    expect(peers).toBeGreaterThanOrEqual(11);
  });

  test("the neighbourhood reads peers concurrently without an unbounded burst", async ({
    page,
  }) => {
    await mockApi(page);
    const extras = Array.from({ length: 8 }, (_, index) => ({
      id: `bulk/k${index}`,
      namespace: "bulk",
      workload: `k${index}`,
      kind: "workload" as const,
      pods: 0,
      ready: 0,
      connections: 10 - index,
    }));
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          nodes: [...SERVICE_MAP.nodes, ...extras],
          edges: [
            ...SERVICE_MAP.edges,
            ...extras.map((node, index) => ({
              client: node.id,
              server: "shop/a",
              client_pod: `uid-${node.workload}`,
              protocol: "tcp",
              connections: 10 - index,
              tx_bytes: 100,
              rx_bytes: 100,
            })),
          ],
        }),
      }),
    );

    let open = false;
    let active = 0;
    let peak = 0;
    let started = 0;
    const waiting: Array<() => void> = [];
    const release = () => {
      open = true;
      for (const resolve of waiting.splice(0)) resolve();
    };
    await page.route(/\/api\/v1\/servicemap\/history\?/, async (route) => {
      const requested = new URL(route.request().url()).searchParams.get("node") ?? "";
      if (!requested.startsWith("bulk/")) return route.fallback();
      started += 1;
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (!open) await new Promise<void>((resolve) => waiting.push(resolve));
        return await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            node: requested,
            from_ns: SERVICE_MAP.from_ns,
            until_ns: SERVICE_MAP.until_ns,
            step_ns: 15_000_000_000,
            points: [],
            edges: [],
            instances: [{ uid: `uid-${requested.slice(5)}`, name: requested.slice(5), ready: true }],
            containers: [],
            runtime: null,
          }),
        });
      } finally {
        active -= 1;
      }
    });

    await openMap(page, "shop/a");
    // Six peers are enough to fill the worker pool; the remaining two wait
    // instead of joining the burst.
    await expect.poll(() => started).toBe(6);
    await page.waitForTimeout(100);
    expect(started).toBe(6);
    expect(peak).toBe(6);

    release();
    await expect.poll(() => started).toBe(8);
    await expect(
      page.getByRole("button", { name: "Open the neighbourhood of k7 (caller)" }),
    ).toBeAttached();
  });

  test("the panel waits for its payloads before it draws anything", async ({ page }) => {
    // Both drawings the reader watches — the neighbourhood cards and the tab
    // charts — used to be rebuilt every time one of their several answers
    // landed. Cards grew a pod row, columns shifted, edge endpoints moved, and
    // ECharts re-animated from an empty option on every feed. The pane and the
    // tabs now say how far along their reads are and mount once, on settled
    // data.
    await mockApi(page);
    // Hold the neighbour and profile answers open so the waiting states are
    // observable instead of flashing past.
    let open = false;
    const waiting: Array<() => void> = [];
    const gate = new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
    const release = () => {
      if (open) return;
      open = true;
      for (const resolve of waiting) resolve();
    };
    await page.route(/\/api\/v1\/servicemap\/history\?/, async (route) => {
      const requested = new URL(route.request().url()).searchParams.get("node") ?? "";
      if (!requested.startsWith("shop/")) return route.fallback();
      await gate;
      return route.fallback();
    });
    await page.route(/\/api\/v1\/timeseries\?/, async (route) => {
      await gate;
      return route.fallback();
    });

    await openMap(page, "shop/a");

    // Waiting: a bar with a real fraction, no cards, no chart yet.
    const progress = page.locator('[data-testid="map-neighborhood-progress"]');
    await expect(progress).toBeVisible();
    await expect(progress.locator('[data-slot="progress-indicator"]')).toBeAttached();
    await expect(page.locator('[data-testid="map-neighborhood-peer"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="map-panel-progress"]')).toBeVisible();
    await expect(page.getByText("Success proxy")).toHaveCount(0);

    release();

    // Settled: the bar is gone and the drawings exist exactly once.
    await expect(progress).toHaveCount(0);
    await expect(page.locator('[data-testid="map-neighborhood-peer"]').first()).toBeAttached();
    await expect(page.getByText("Success proxy")).toBeVisible();
    await expect(page.locator('[data-testid="map-panel-progress"]')).toHaveCount(0);
  });

  test("the default tab opens without waiting for profile payloads", async ({ page }) => {
    await mockApi(page);
    let timeseriesCalls = 0;
    const waiting: Array<() => void> = [];
    const gate = new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
    await page.route(/\/api\/v1\/timeseries\?/, async (route) => {
      timeseriesCalls += 1;
      await gate;
      return route.fallback();
    });

    const panel = await openMap(page, "shop/a");
    // SLO only needs the network history; the timeseries and flamegraph are
    // fetched when CPU/Memory/Profiling asks for them.
    await expect(panel.locator('[data-testid="map-panel-progress"]')).toHaveCount(0);
    expect(timeseriesCalls).toBe(0);

    await panel.getByRole("tab", { name: "CPU" }).click();
    await expect.poll(() => timeseriesCalls).toBeGreaterThan(0);
    for (const resolve of waiting) resolve();
    await expect(panel.locator('[data-testid="map-panel-progress-cpu"]')).toHaveCount(0);
  });

  test("switching views reuses the cached service map until the range changes", async ({ page }) => {
    const captured = await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    const card = page.locator('[data-testid="map-node"][data-node="shop/a"]');
    await expect(card).toBeVisible();

    const mapCalls = () => captured.filter((call) => call.path === "/servicemap").length;
    const before = mapCalls();
    expect(before).toBeGreaterThan(0);

    // Leaving and coming back inside the same window reuses the payload: no
    // request, no late answer replacing the drawing.
    await page.locator('[data-view="overview"]').click();
    await page.locator('[data-view="servicemap"]').click();
    await expect(card).toBeVisible();
    expect(mapCalls()).toBe(before);

    // A different window is a different map, so it is read again.
    await page.locator('[data-testid="relative-range"]').click();
    await page.locator('[data-range="6h"]').click();
    await expect.poll(mapCalls).toBe(before + 1);
    await expect(card).toBeVisible();
  });

  test("a hop to a peer that has no card is not drawn", async ({ page }) => {
    // A peer can be present in the edge list but not renderable (no node in the
    // window). Its slot has no card, so the layout must not invent an anchor for
    // it: the curve would otherwise stop in empty space, which is what a
    // "line without a destination" is.
    await mockApi(page);
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          edges: [
            ...SERVICE_MAP.edges,
            {
              client: "shop/a",
              server: "shop/ghost",
              protocol: "tcp",
              client_container: "app",
              server_container: "ghost",
              connections: 9,
              tx_bytes: 100,
              rx_bytes: 100,
            },
          ],
        }),
      }),
    );
    await openMap(page, "shop/a");
    await expect(
      page.locator('[data-testid="map-neighborhood-edges"] path[data-from]').first(),
    ).toBeAttached();

    const stray = await page.evaluate(() => {
      const rects = [
        ...document.querySelectorAll(
          '[data-testid="map-neighborhood-self"], [data-testid="map-neighborhood-peer"]',
        ),
      ].map((el) => el.getBoundingClientRect());
      const ports = [...document.querySelectorAll("[data-container-port]")].map((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      const inside = (p: { x: number; y: number }) =>
        rects.some((r) => p.x >= r.x - 2 && p.x <= r.right + 2 && p.y >= r.y - 2 && p.y <= r.bottom + 2) ||
        ports.some((port) => Math.hypot(port.x - p.x, port.y - p.y) < 2);
      return [
        ...document.querySelectorAll<SVGPathElement>(
          '[data-testid="map-neighborhood-edges"] path[data-from]',
        ),
      ].flatMap((path) => {
        const matrix = path.getScreenCTM();
        if (!matrix) return [];
        return ["data-start", "data-end"].flatMap((attribute) => {
          const [x, y] = (path.getAttribute(attribute) ?? "").split(",").map(Number);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
          const p = { x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f };
          return inside(p)
            ? []
            : [{ from: path.getAttribute("data-from"), to: path.getAttribute("data-to"), attribute }];
        });
      });
    });

    expect(stray).toEqual([]);
    await expect(page.locator('[data-testid="map-neighborhood-edges"] path[data-to*="ghost"]')).toHaveCount(0);
  });

  test("the neighbourhood draws every hop from container to container", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await expect(
      page.locator('[data-testid="map-neighborhood-edges"] path[data-from]').first(),
    ).toBeAttached();

    // `shop/c → shop/a` carries `app` on both ends and both cards draw an `app`
    // row, so the curve has to start and end on those rows' port dots. A line
    // ending on a card's header port means the panel lost the container — the
    // misalignment this pins down.
    const report = await page.evaluate(() => {
      const ports = [...document.querySelectorAll("[data-container-port]")].map((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      const onPort = (point: { x: number; y: number }) =>
        ports.some((port) => Math.hypot(port.x - point.x, port.y - point.y) < 1.6);
      const paths = [
        ...document.querySelectorAll('[data-testid="map-neighborhood-edges"] path[data-from]'),
      ];
      return paths.map((el) => {
        const path = el as SVGPathElement;
        const matrix = path.getScreenCTM();
        const pointOf = (attribute: string) => {
          const [x, y] = (path.getAttribute(attribute) ?? "")
            .split(",")
            .map(Number);
          if (!matrix || !Number.isFinite(x) || !Number.isFinite(y)) return { x: NaN, y: NaN };
          return {
            x: matrix.a * x + matrix.c * y + matrix.e,
            y: matrix.b * x + matrix.d * y + matrix.f,
          };
        };
        return {
          from: path.getAttribute("data-from") ?? "",
          to: path.getAttribute("data-to") ?? "",
          startOnPort: onPort(pointOf("data-start")),
          endOnPort: onPort(pointOf("data-end")),
        };
      });
    });

    expect(report.length).toBeGreaterThan(0);
    for (const hop of report) {
      // The external peer has no container rows, so its card header is the only
      // possible endpoint; every in-cluster hop must land on a row.
      if (hop.to.includes("192.0.2.10")) continue;
      expect(hop.from, JSON.stringify(hop)).toContain("::app");
      expect(hop.to, JSON.stringify(hop)).toContain("::app");
      expect(hop.startOnPort, JSON.stringify(hop)).toBe(true);
      expect(hop.endOnPort, JSON.stringify(hop)).toBe(true);
    }
  });
});

test.describe("memory page", () => {
  test("lists Go workloads and flips the heap switch per row", async ({ page }) => {
    const captured = await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="memory"]').click();

    // `shop/a` comes from coverage, `shop/c` from the map's runtime label: both
    // are Go, and both must offer the switch even though only `a` has data.
    await expect(page.locator('th', { hasText: "Go heap" })).toBeVisible();
    const toggles = page.locator('[data-testid="memory-goheap-toggle"]');
    await expect(toggles).toHaveCount(2);

    const rowC = page.locator("tr", { hasText: "shop/c" });
    await expect(rowC).toContainText("Go");
    await rowC.locator('[data-testid="memory-goheap-toggle"]').click();

    const put = captured.find(
      (call) => call.method === "PUT" && call.path === "/profiling/directives",
    );
    expect(put?.body).toMatchObject({ workload: "shop/c", enabled: true, kind: "go_heap" });
  });

  test("uses the shared time controls, filters rows, and pages the list", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="memory"]').click();

    // Memory uses the shared time header and its own workload filters.
    await expect(page.locator('[data-testid="toolbar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="filter-bar"]')).toHaveCount(0);
    await expect(page.locator("header #range-mode")).toBeVisible();

    const search = page.locator('[data-testid="memory-search"]');
    await search.fill("shop/c");
    await expect(page.locator("tr", { hasText: "shop/a" })).toHaveCount(0);
    await expect(page.locator("tr", { hasText: "shop/c" })).toHaveCount(1);

    // Two rows fit on one page.
    await expect(page.locator('[data-testid="memory-pager-next"]')).toBeDisabled();
    await search.fill("");
    await expect(page.locator("tr", { hasText: "shop/a" })).toHaveCount(1);
    await expect(page.locator('[data-testid="memory-pager-prev"]')).toBeDisabled();
  });
});

test("opens a workload memory flamegraph from its process detail", async ({ page }) => {
  const captured = await mockApi(page);
  await page.goto("/#/memory?type=cpu&range=1h&tenant=default");
  const row = page.locator('[data-testid="memory-row"]').filter({ hasText: "shop/a" }).first();
  await row.click();
  await expect(page.locator('[data-testid="memory-processes"]')).toContainText("42");
  await page.getByRole("button", { name: "Open memory flamegraph" }).click();
  await expect(page).toHaveURL(/#\/flamegraph\?[^#]*type=inuse_space/);
  await expect.poll(() => captured.some((call) => {
    const query = new URLSearchParams(call.query);
    return call.path.startsWith("/flamegraph") && (query.get("type") === "inuse_space" || query.get("profile_type") === "inuse_space") &&
      call.query.includes("k8s_namespace") && call.query.includes("k8s_workload");
  })).toBe(true);
});

test.describe("sql page", () => {
  test("shows results when a live query outlasts the refresh interval", async ({ page }) => {
    await mockApi(page);
    await page.route(/\/api\/v1\/sql\?/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3500));
      await route.fallback();
    });

    await page.goto("/#/sql?tenant=default");
    await expect(page.locator('[data-testid="sql-hot-row"]')).toHaveCount(2);
  });

  test("shows the live SQL overview and switches the inspected statement", async ({ page }) => {
    const captured = await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="sql"]').click();

    await expect(page.locator('[data-testid="sql-view"]')).toBeVisible();
    await expect(page.locator('header [data-testid="sql-refresh"]')).toBeVisible();
    await expect(page.locator('header [data-testid="sql-live"]')).toBeVisible();
    await expect(page.locator('[data-testid="toolbar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="filter-bar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="time-bar"]')).toHaveCount(0);

    await expect(page.getByText("120", { exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="sql-activity-chart"]')).toBeVisible();
    await expect(page.locator('[data-testid="sql-hot-row"]')).toHaveCount(2);
    await expect(page.locator('[data-testid="sql-recent-row"]')).toHaveCount(2);
    await expect(page.locator('[data-testid="sql-detail"]')).toHaveCount(0);
    await page.locator('[data-testid="sql-hot-row"]').first().click();
    await expect(page.locator('[data-testid="sql-detail-text"]')).toContainText(/SELECT \*\s+FROM orders\s+WHERE id = \?/);

    const first = captured.find((call) => call.path === "/sql");
    expect(first?.query).toContain("from=now-15m");
    expect(first?.query).toContain("buckets=60");
    expect(first?.query).toContain("limit=15");

    await page.locator('[data-testid="sql-hot-row"]').nth(1).click();
    await expect(page.locator('[data-testid="sql-detail-text"]')).toContainText(
      /UPDATE inventory SET stock = \?\s+WHERE sku = \?/,
    );

    await page.getByRole("combobox", { name: "Range" }).click();
    await page.getByRole("option", { name: "Last hour" }).click();
    await expect
      .poll(() => captured.some((call) => call.path === "/sql" && call.query.includes("from=now-60m")))
      .toBe(true);
  });

  test("searches, filters and switches the SQL chart to a normalised stack", async ({ page }) => {
    const captured = await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="sql"]').click();

    await expect(page.locator('[data-testid="sql-filters"]')).toBeVisible();
    await expect(page.locator('[data-testid="sql-activity-chart"]')).toBeVisible();

    await page.locator('[data-testid="sql-search"]').fill("orders");
    await expect
      .poll(() => captured.some((call) => call.path === "/sql" && call.query.includes("q=orders")))
      .toBe(true);

    await page.getByRole("combobox", { name: "Protocol" }).click();
    await page.getByRole("option", { name: "mysql", exact: true }).click();
    await expect
      .poll(() => captured.some((call) => call.path === "/sql" && call.query.includes("protocol=mysql")))
      .toBe(true);
    await expect(page.locator('[data-testid="sql-clear-filters"]')).toBeVisible();

    await page.locator('[data-testid="sql-chart-normalized"]').click();
    await expect(page.locator('[data-testid="sql-chart-normalized"]')).toHaveAttribute("aria-pressed", "true");

    await page.locator('[data-testid="sql-clear-filters"]').click();
    await expect
      .poll(() =>
        captured.some(
          (call) =>
            call.path === "/sql" &&
            call.query.includes("buckets=60") &&
            !call.query.includes("q=") &&
            !call.query.includes("protocol="),
        ),
      )
      .toBe(true);
  });

  test("a node's SQL tab and the SQL view navigate to each other", async ({ page }) => {
    const captured = await mockApi(page);
    const panel = await openMap(page, "shop/a");
    await panel.getByRole("tab", { name: "SQL" }).click();
    // Both directions are read: the node can be a client and a server.
    await expect(page.locator('[data-testid="node-sql-statements"]')).toHaveCount(2);
    await expect(page.locator('[data-testid="node-sql-row"]')).toHaveCount(4);
    await expect
      .poll(
        () =>
          captured.some(
            (call) =>
              call.path === "/sql" && call.query.includes("client=shop%2Fa"),
          ) &&
          captured.some(
            (call) =>
              call.path === "/sql" && call.query.includes("server=shop%2Fa"),
          ),
      )
      .toBe(true);

    await page.locator('[data-testid="node-sql-row"]').first().click();
    await expect(page.locator('[data-testid="sql-view"]')).toBeVisible();
    await expect(page.locator('header [data-testid="sql-refresh"]')).toBeVisible();
    await expect(page.locator('header [data-testid="sql-live"]')).toBeVisible();
    await expect(page.locator('[data-testid="sql-detail-text"]')).toContainText(
      "SELECT * FROM orders WHERE id = ?",
    );
    // The jump filters by the exact node id, not by a free-text name search.
    await expect
      .poll(() =>
        captured.some(
          (call) =>
            call.path === "/sql" &&
            call.query.includes("client=shop%2Fa") &&
            call.query.includes("q=SELECT"),
        ),
      )
      .toBe(true);

    // The initiating node in the SQL detail leads back to the map drawer and
    // lands directly on the SQL tab instead of making the operator find it.
    await page.locator('[data-testid="sql-initiator-link"]').first().click();
    await expect(page.locator('[data-testid="map-panel"]')).toHaveAttribute("data-state", "open");
    expect(page.url()).toContain("node=shop%2Fa");
    await expect(page.locator('[data-testid="map-tab-sql"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator('[data-testid="node-sql-statements"]')).toHaveCount(2);
  });
});

test.describe("flamegraph streaming", () => {
  test("ranges wider than an hour read the streamed graph", async ({ page }) => {
    await mockApi(page);
    // Registered after the catch-all, so it wins for the streamed path.
    let streamed = 0;
    await page.route("**/api/v1/flamegraph/stream**", async (route) => {
      streamed += 1;
      const body = [
        JSON.stringify({
          meta: { total: 5, unit: "nanoseconds", samples: 2, truncated: false, count: 3 },
        }),
        JSON.stringify({
          nodes: {
            names: ["root", "main", "work"],
            levels: [-1, 0, 0],
            values: [5, 3, 2],
            sample_counts: [2, 1, 1],
          },
        }),
        "",
      ].join("\n");
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
        body,
      });
    });

    await page.goto("/");
    await page.locator('[data-view="flamegraph"]').click();
    await expect(page.locator("canvas.fg-canvas")).toBeVisible();

    await page.locator('[data-testid="relative-range"]').click();
    await page.locator('[data-range="6h"]').click();

    // The six-hour window must go through the streamed endpoint, not one body.
    await expect.poll(() => streamed).toBeGreaterThan(0);
    await expect(page.locator("canvas.fg-canvas")).toBeVisible();
  });
});

test.describe("overview", () => {
  test("lists the agents that reported in the window", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="overview"]').click();

    const card = page.locator('[data-testid="overview-agents"]');
    await expect(card).toBeVisible();
    await expect(card.locator('[data-testid="overview-agent"]')).toHaveCount(2);
    await expect(card).toContainText("desk-worker-1");
    await expect(card).toContainText("live");
  });
});

test("keeps the headbar stable while editing an absolute range", async ({ page }) => {
  await page.setViewportSize({ width: 1158, height: 947 });
  await mockApi(page);
  await page.goto("/#/overview?type=cpu&range=1h&tenant=default");
  const header = page.locator(".dashboard-headbar");
  await expect(header.locator("#relative-range")).toBeVisible();
  const initial = await header.boundingBox();
  await header.locator('[data-mode="absolute"]').click();
  await expect(header.locator("#date-range-picker")).toBeVisible();
  expect(await header.boundingBox()).toEqual(initial);

  await header.locator("#date-range-picker").click();
  await expect(page.locator("#abs-from")).toBeVisible();
  expect(await header.boundingBox()).toEqual(initial);
  await page.locator("#abs-apply").click();
  await expect(page.locator("#abs-from")).toBeHidden();
});

test("aligns the single-row headbar across dashboard views", async ({ page }) => {
  await page.setViewportSize({ width: 1158, height: 947 });
  await mockApi(page);
  await page.goto("/#/compare?type=cpu&range=1h&tenant=default");
  const header = page.locator(".dashboard-headbar");
  const controls = header.locator(".dashboard-headbar-controls");
  await expect(header.locator("#relative-range")).toBeVisible();
  const initial = await header.boundingBox();
  const shelf = await page.locator(".glass-filter-shelf").boundingBox();
  expect(initial?.x).toBe(shelf?.x);
  expect(initial?.width).toBe(shelf?.width);
  for (const view of ["compare", "overview", "servicemap", "sql", "flamegraph", "top", "timeseries", "memory", "labels"]) {
    await page.locator(`#tabs [data-view="${view}"]`).click();
    await expect(header.locator(view === "sql" ? '[data-testid="sql-live"]' : "#relative-range")).toBeVisible();
    expect(await header.boundingBox()).toEqual(initial);
    const widths = await controls.evaluate((row) => ({ scroll: row.scrollWidth, visible: row.clientWidth }));
    expect(widths.scroll, view).toBeLessThanOrEqual(widths.visible + 1);
    const tenant = await header.getByRole("combobox", { name: "Tenant" }).boundingBox();
    const refresh = await header.getByRole("button", { name: "Refresh", exact: true }).boundingBox();
    expect(tenant?.x).toBeGreaterThan(refresh?.x ?? 0);
    expect(Math.abs((tenant!.y + tenant!.height / 2) - (refresh!.y + refresh!.height / 2))).toBeLessThan(1);
  }
});

test("keeps the segmented controls pill-shaped on hover", async ({ page }) => {
  await page.setViewportSize({ width: 1158, height: 947 });
  await mockApi(page);
  await page.goto("/#/servicemap?type=cpu&range=1h&tenant=default");

  for (const group of ["range-mode", "map-metric"]) {
    const segments = page.locator(`#${group}`).getByRole("radio");
    await expect(segments).toHaveCount(3);
    for (const segment of await segments.all()) {
      await segment.hover();
      const corners = await segment.evaluate((button) => {
        const style = getComputedStyle(button);
        return [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomRightRadius,
          style.borderBottomLeftRadius,
        ].map((radius) => parseFloat(radius));
      });
      expect(new Set(corners).size).toBe(1);
      expect(corners[0]).toBeGreaterThanOrEqual((await segment.boundingBox())!.height / 2);
    }
  }
});

test("debug shows individual agents, active probes and an attachment error", async ({ page }) => {
  await mockApi(page);
  await page.route("**/api/v1/debug/agents", (route) => route.fulfill({
    json: { agents: [
      { id: "agent-a", node: "worker-a", version: "test", state: "running", stale: false,
        last_seen_ns: 1_800_000_000_000_000_000, dropped_reports: 0, dropped_maps: 0, probes: [
          { kind: "kprobe", name: "tcp_sendmsg", state: "attached", attached: 1 },
          { kind: "uprobe", name: "GoTls", state: "error", attached: 0, error: "writer symbol missing" },
        ] },
      { id: "agent-b", node: "worker-b", version: "test", state: "running", stale: true,
        last_seen_ns: 1_800_000_000_000_000_000, dropped_reports: 0, dropped_maps: 0, probes: [] },
    ] },
  }));
  await page.goto("/#/debug?tenant=default");
  await expect(page.getByRole("heading", { name: "Debug" })).toBeVisible();
  await expect(page.getByText("worker-a", { exact: true })).toBeVisible();
  await expect(page.getByText("writer symbol missing")).toBeVisible();
  await expect(page.getByText("Stale", { exact: true })).toBeVisible();
});
