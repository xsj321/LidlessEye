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
      connections: 3,
      tx_bytes: 700,
      rx_bytes: 100,
    },
  ],
};

// Large enough to cross the D3 renderer's >1500-node canvas hybrid, small
// enough to build in a test. A chain keeps the layout cheap and deterministic.
function bigServiceMap() {
  const nodes = Array.from({ length: 1501 }, (_, index) => ({
    id: `bench/n${index}`,
    namespace: "bench",
    workload: `n${index}`,
    kind: "workload" as const,
    pods: 0,
    ready: 0,
    connections: 1,
  }));
  const edges = nodes.slice(0, -1).map((node, index) => ({
    client: node.id,
    server: nodes[index + 1].id,
    protocol: "tcp",
    connections: 1,
  }));
  return { ...SERVICE_MAP, nodes, edges };
}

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

type Captured = { method: string; path: string; body: unknown };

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
    captured.push({ method, path, body });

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

async function clickMapCard(page: Page, nodeId: string) {
  // `screenOf` is available as soon as the data is set, but the map settles its
  // zoom one tick later. Clicking the pre-fit coordinate can miss the card, so
  // wait until the map reports that the view is final.
  await page.waitForFunction(
    (id) => {
      const api = (window as unknown as {
        __d3Map?: { screenOf?: (id: string) => unknown; fitted?: boolean };
      }).__d3Map;
      return Boolean(api?.fitted && api.screenOf?.(id));
    },
    nodeId,
  );
  const point = await page.evaluate((id) => {
    const host = document.querySelector('[data-testid="map-graph"]');
    const api = (window as unknown as { __d3Map?: { screenOf: (id: string) => unknown } }).__d3Map;
    if (!host || !api) return null;
    const raw = api.screenOf(id) as number[] | { x: number; y: number };
    const x = Array.isArray(raw) ? raw[0] : raw.x;
    const y = Array.isArray(raw) ? raw[1] : raw.y;
    const rect = host.getBoundingClientRect();
    return { x: rect.x + x, y: rect.y + y };
  }, nodeId);
  expect(point).not.toBeNull();
  if (!point) return;
  await page.mouse.click(point.x, point.y);
}

async function mapModel(page: Page) {
  return page.evaluate(() => {
    const svg = document.querySelector('[data-testid="map-graph"]');
    if (!svg) return null;
    return {
      nodes: Array.from(svg.querySelectorAll("[data-node]")).map((node) => node.getAttribute("data-id") ?? ""),
      edges: Array.from(svg.querySelectorAll("[data-edge]")).map((edge) => ({
        from: edge.getAttribute("data-client") ?? "",
        to: edge.getAttribute("data-server") ?? "",
        opacity: Number(edge.getAttribute("opacity") ?? 1),
      })),
    };
  });
}

async function openMap(page: Page, nodeId: string) {
  await page.goto("/");
  await page.locator('[data-view="servicemap"]').click();
  await expect(page.getByTestId("map-graph")).toBeVisible();
  await clickMapCard(page, nodeId);
  const panel = page.locator('[data-testid="map-panel"]');
  await expect(panel).toHaveAttribute("data-state", "open");
  return panel;
}

async function neighborhoodModel(page: Page) {
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="map-neighborhood-graph"] [data-card]')));
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="map-neighborhood-graph"]');
    if (!root) return null;
    return {
      nodes: Array.from(root.querySelectorAll("[data-card]")).map((card) => ({
        id: card.getAttribute("data-card-key") ?? "",
        node: card.getAttribute("data-id") ?? undefined,
        ports: Array.from(card.querySelectorAll("[data-row]")).map((row) => row.getAttribute("data-port") ?? ""),
      })),
      edges: Array.from(root.querySelectorAll("[data-nedge]")).map((edge) => ({
        from: edge.getAttribute("data-client") ?? "",
        to: edge.getAttribute("data-server") ?? "",
        sourcePort: edge.getAttribute("data-source-port") ?? "",
        targetPort: edge.getAttribute("data-target-port") ?? "",
        sourceContainer: edge.getAttribute("data-source-container") ?? "",
        targetContainer: edge.getAttribute("data-target-container") ?? "",
      })),
    };
  });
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
      return Math.abs(el.getBoundingClientRect().bottom - window.innerHeight) < 1;
    });
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    if (!box || !viewport) return;

    // Full width, pinned to the bottom, and about half the window tall.
    expect(Math.abs(box.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - viewport.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.y + box.height - viewport.height)).toBeLessThanOrEqual(2);
    expect(box.height / viewport.height).toBeGreaterThan(0.4);
    expect(box.height / viewport.height).toBeLessThan(0.8);

    // Drag handle and side-by-side panes.
    await expect(page.locator('[data-testid="map-panel-resize"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-neighborhood"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-split-resize"]')).toBeVisible();
    await expect(page.locator('[data-testid="map-tab-profiling"]')).toBeVisible();

    // Fold and restore.
    await page.locator('[data-testid="map-neighborhood-toggle"]').click();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toHaveCount(0);
    await page.locator('[data-testid="map-neighborhood-toggle"]').click();
    await expect(page.locator('[data-testid="map-neighborhood-pane"]')).toBeVisible();
  });

  test("focus keeps only the edges that touch the selected node", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    const before = await mapModel(page);
    expect(before?.edges).toHaveLength(4);

    await page.locator('[data-testid="map-focus"]').click();

    // `a → b`, `c → a`, and `a → external` remain; the peer-to-peer `c → b`
    // must be gone. The lens is applied in the graph model, so poll the model.
    await expect.poll(async () => (await mapModel(page))?.edges.length).toBe(3);
    const after = await mapModel(page);
    expect(after?.edges.some((edge) => edge.from === "shop/c" && edge.to === "shop/b")).toBe(false);
  });

  test("the profiling tab draws a sized flamegraph", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await page.locator('[data-testid="map-tab-profiling"]').click();

    // The profile selector must default to a real type instead of "none", and
    // it has to be clickable even when only one type exists.
    const select = page.locator('[data-testid="map-profiling-profile-type"]');
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue("cpu");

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
    await expect(canvas.locator("canvas")).toHaveCount(1);
  });

  test("the legend spotlights one kind at a time", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");

    // Every edge is drawn before any spotlight is chosen.
    const first = (await mapModel(page))?.edges.find(
      (edge) => edge.from === "shop/c" && edge.to === "shop/a",
    );
    expect(first?.opacity).toBeGreaterThan(0.5);

    const external = page.locator('[data-testid="map-kind-external"]');
    await external.click();
    await expect(external).toHaveAttribute("aria-pressed", "true");

    // The workload-only edge steps back; the edge into the external node stays.
    await expect
      .poll(async () => {
        const model = await mapModel(page);
        return model?.edges.find((edge) => edge.from === "shop/c" && edge.to === "shop/a")?.opacity ?? 1;
      })
      .toBeLessThan(0.2);
    const toExternal = (await mapModel(page))?.edges.find(
      (edge) => edge.from === "shop/a" && edge.to === "192.0.2.10",
    );
    expect(toExternal?.opacity).toBeGreaterThan(0.5);

    await external.click();
    await expect(external).toHaveAttribute("aria-pressed", "false");
    await expect
      .poll(async () => {
        const model = await mapModel(page);
        return model?.edges.find((edge) => edge.from === "shop/c" && edge.to === "shop/a")?.opacity ?? 0;
      })
      .toBeGreaterThan(0.5);
  });

  test("the neighbourhood draws one card per pod", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await expect(page.getByTestId("map-neighborhood-graph")).toBeVisible();

    // `shop/a` has two replicas; each pod gets its own card (and therefore its
    // own container rows) instead of both being folded into one workload card.
    const model = await neighborhoodModel(page);
    expect(model?.nodes.filter((node) => node.node === "shop/a")).toHaveLength(2);
  });

  test("a hop to a peer that has no card is not drawn", async ({ page }) => {
    // A peer can be present in the edge list but not renderable (no node in the
    // window). It gets no card and therefore no ports, so the model must not
    // hold a link for it; otherwise G6 would route a curve into empty space.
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
    await expect(page.getByTestId("map-neighborhood-graph")).toBeVisible();

    const model = await neighborhoodModel(page);
    expect(model?.edges.some((edge) => edge.to === "shop/ghost" || edge.from === "shop/ghost")).toBe(false);
    expect(model?.nodes.some((node) => node.node === "shop/ghost")).toBe(false);
  });

  test("the neighbourhood draws every hop from container to container", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    await expect(page.getByTestId("map-neighborhood-graph")).toBeVisible();

    // `shop/c → shop/a` carries `app` on both ends, and both cards declare an
    // `app` row, so the link must name those ports. A `:card` port means the
    // container was lost — the misalignment this pins down.
    const model = await neighborhoodModel(page);
    expect(model?.edges.length).toBeGreaterThan(0);
    for (const hop of model?.edges ?? []) {
      // The external peer declares no containers, so its header port is the
      // only honest endpoint.
      if (hop.to === "192.0.2.10") continue;
      expect(hop.sourceContainer, JSON.stringify(hop)).toBe("app");
      expect(hop.targetContainer, JSON.stringify(hop)).toBe("app");
    }
  });

  test("two callees that talk to each other get a gutter arc", async ({ page }) => {
    await mockApi(page);
    // `shop/b` and the external host are both callees of `shop/a`. Their own
    // hop must not be routed through the columns, so it becomes an arc.
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          edges: [
            ...SERVICE_MAP.edges,
            {
              client: "shop/b",
              server: "192.0.2.10",
              protocol: "tcp",
              connections: 7,
              tx_bytes: 2_000,
              rx_bytes: 1_000,
            },
          ],
        }),
      }),
    );
    await openMap(page, "shop/a");

    const arcs = page.locator('[data-testid="map-neighborhood-graph"] [data-arc]');
    await expect(arcs).toHaveCount(1);
    const ends = [await arcs.first().getAttribute("data-from"), await arcs.first().getAttribute("data-to")].sort();
    expect(ends).toEqual(["192.0.2.10", "shop/b"]);
    // The peer hop is an arc, not a link routed through the columns.
    await expect(page.locator('[data-nedge][data-server="192.0.2.10"][data-client="shop/b"]')).toHaveCount(0);
  });

  test("long node names keep their tail and expose the full name", async ({ page }) => {
    const longName = "checkoutservice-canary-v2-7d9f8b6c4-mn2xk";
    await mockApi(page);
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          ...SERVICE_MAP,
          nodes: SERVICE_MAP.nodes.map((node) =>
            node.id === "shop/a" ? { ...node, workload: longName } : node,
          ),
        }),
      }),
    );
    await openMap(page, "shop/a");

    // End truncation would hide "mn2xk" — the part that distinguishes this
    // rollout from the previous one — so the card keeps both ends.
    const label = page.locator('[data-testid="map-graph"] g[data-node][data-id="shop/a"] .d3-title');
    const text = (await label.textContent()) ?? "";
    expect(text).toContain("…");
    expect(text.endsWith("mn2xk")).toBe(true);

    // The native tooltip carries the string the label cannot.
    const full = page.locator('[data-testid="map-graph"] g[data-node][data-id="shop/a"] title');
    expect(await full.textContent()).toContain(longName);

    const heading = page.locator("#map-panel-title");
    expect(await heading.textContent()).toBe(longName);
    await expect(heading).toHaveAttribute("title", longName);
  });

  test("walking into a neighbour keeps the main canvas view and window", async ({ page }) => {
    const captured = await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    await page.waitForFunction(() => {
      const api = (window as unknown as { __d3Map?: { fitted?: boolean; nodes: unknown[] } }).__d3Map;
      return api?.fitted === true && api.nodes.length > 0;
    });
    const transform = () =>
      page.evaluate(() => (window as unknown as { __d3Map: { transform(): unknown } }).__d3Map.transform());
    const mapRequests = () => captured.filter((call) => call.path.startsWith("/servicemap?")).length;

    const before = await transform();
    const requests = mapRequests();
    await clickMapCard(page, "shop/a");
    const panel = page.getByTestId("map-panel");
    await expect(panel).toHaveAttribute("data-state", "open");
    expect(await transform()).toEqual(before);
    expect(mapRequests()).toBe(requests);

    // A neighbour click re-centres the sheet only; the canvas keeps its
    // zoom/pan and the data window is not re-queried.
    // Aim at the card header: a row click intentionally drills up to the
    // owning workload, but the header is the plain selection.
    await page
      .locator('[data-testid="map-neighborhood-graph"] [data-card][data-id="shop/c"]')
      .click({ position: { x: 20, y: 10 } });
    await expect(panel).toContainText("shop/c");
    expect(await transform()).toEqual(before);
    expect(mapRequests()).toBe(requests);

    await page.keyboard.press("Escape");
    await expect(panel).not.toHaveAttribute("data-state", "open");
    expect(await transform()).toEqual(before);
  });

  test("a 470 px pane uses two columns and the side switch", async ({ page }) => {
    // The pre-0.4.60 default split (1/3 of 1440 px) leaves the neighbourhood
    // pane at ~475 px, where three columns cannot fit.
    await page.addInitScript(() => localStorage.setItem("lidlesseye.map.panel.split", "0.33"));
    await mockApi(page);
    await openMap(page, "shop/a");

    const neighbourhood = page.getByTestId("map-neighborhood");
    await expect(neighbourhood).toHaveAttribute("data-density", "narrow");
    await expect(page.getByTestId("nb-side-callees")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-card][data-card-kind="callers"]')).toHaveCount(0);
    // The two-column layout fits at the fit floor instead of needing a pan.
    const viewWidth = await page.evaluate(
      () => (window as unknown as { __d3Neighborhood?: { width?: number } }).__d3Neighborhood?.width ?? 0,
    );
    const host = await page.getByTestId("map-neighborhood-graph").boundingBox();
    expect(host).not.toBeNull();
    expect(viewWidth * 0.9).toBeLessThanOrEqual(host?.width ?? 0);

    await page.getByTestId("nb-side-callers").click();
    await expect(page.locator('[data-card][data-card-kind="callers"]')).toHaveCount(1);
    await expect(page.locator('[data-card][data-card-kind="callees"]')).toHaveCount(0);
  });

  test("canvas mode still selects a card by pointer", async ({ page }) => {
    await mockApi(page);
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify(bigServiceMap()) }),
    );
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    await page.waitForFunction(
      () => {
        const api = (window as unknown as { __d3Map?: { fitted?: boolean; nodes: unknown[] } }).__d3Map;
        return api?.fitted === true && api.nodes.length > 1500;
      },
      undefined,
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("map-hybrid-canvas")).toBeVisible();

    const target = await page.evaluate(() => {
      const api = (window as unknown as {
        __d3Map: { nodes: Array<{ id: string }>; screenOf(id: string): [number, number] | null };
      }).__d3Map;
      const host = document.querySelector('[data-testid="map-graph"]') as HTMLElement;
      const rect = host.getBoundingClientRect();
      for (const node of api.nodes) {
        const point = api.screenOf(node.id);
        if (!point) continue;
        if (point[0] > 24 && point[1] > 24 && point[0] < rect.width - 24 && point[1] < rect.height - 24) {
          return { id: node.id, x: rect.x + point[0], y: rect.y + point[1] };
        }
      }
      return null;
    });
    expect(target).not.toBeNull();
    if (!target) return;
    await page.mouse.click(target.x, target.y);
    const panel = page.getByTestId("map-panel");
    await expect(panel).toHaveAttribute("data-state", "open");
    await expect(panel).toContainText(target.id);
  });

  test("keyboard focus reaches and opens a canvas card", async ({ page }) => {
    await mockApi(page);
    await page.route(/\/api\/v1\/servicemap\?/, (route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify(bigServiceMap()) }),
    );
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    await page.waitForFunction(
      () => {
        const api = (window as unknown as { __d3Map?: { fitted?: boolean; nodes: unknown[] } }).__d3Map;
        return api?.fitted === true && api.nodes.length > 1500;
      },
      undefined,
      { timeout: 30_000 },
    );
    const host = page.getByTestId("map-graph");
    await host.focus();
    await expect(host).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const focused = await page.evaluate(
      () => (window as unknown as { __d3Map: { keyboardFocused(): string | null } }).__d3Map.keyboardFocused(),
    );
    expect(focused).toBeTruthy();
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("map-panel");
    await expect(panel).toHaveAttribute("data-state", "open");
    if (focused) await expect(panel).toContainText(focused);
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

  test("hides the query chrome, filters rows, and pages the list", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.locator('[data-view="memory"]').click();

    // The memory page has its own search and range; the profile/time controls
    // would only resize the table.
    await expect(page.locator('[data-testid="toolbar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="filter-bar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="time-bar"]')).toHaveCount(0);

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
  test("a metrics-only refresh keeps the map viewport", async ({ page }) => {
    // The map used to rebuild every element on any payload, which reset the
    // zoom on each auto-refresh tick. Only a structural change may do that.
    await mockApi(page);
    let calls = 0;
    await page.route(/\/api\/v1\/servicemap\?/, (route) => {
      calls += 1;
      const body = JSON.parse(JSON.stringify(SERVICE_MAP)) as typeof SERVICE_MAP;
      if (calls > 1) body.edges[0].connections = 9000;
      void route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    });

    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    await expect(page.getByTestId("map-graph")).toBeVisible();
    await page.waitForFunction(() => Boolean((window as unknown as { __d3Map?: { fitted?: boolean } }).__d3Map?.fitted));
    const before = await page.evaluate(
      () => (window as unknown as { __d3Map: { zoom(): number } }).__d3Map.zoom(),
    );

    await page.getByRole("button", { name: /refresh/i }).first().click();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const path = document.querySelector('[data-testid="map-graph"] [data-edge] path');
          return path ? Number(path.getAttribute("stroke-width") ?? 0) : 0;
        }),
      )
      .toBeGreaterThan(2);

    const after = await page.evaluate(
      () => (window as unknown as { __d3Map: { zoom(): number } }).__d3Map.zoom(),
    );
    expect(Math.abs(after - before)).toBeLessThan(0.001);
  });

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

  test("the neighbourhood folds either side column", async ({ page }) => {
    await mockApi(page);
    await openMap(page, "shop/a");
    const cards = page.locator("[data-card][data-card-kind]");
    const all = await cards.count();
    expect(all).toBeGreaterThan(2);
    const toggle = page.getByTestId("nb-callees-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(cards).toHaveCount(all - 2);
    await toggle.click();
    await expect(cards).toHaveCount(all);
  });

  test("hovering a map edge shows its numbers", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.locator("[data-view=\"servicemap\"]").click();
    await page.waitForFunction(() => (window.__d3Map?.nodes.length ?? 0) > 0 && window.__d3Map?.fitted === true);
    const edge = page.locator("[data-testid=\"map-graph\"] [data-edge]:not([style*=\"display: none\"]) path").first();
    await edge.waitFor({ state: "attached" });
    // The routed edge is an L-shape, so the middle of its bounding box is
    // empty space: walk the path itself and hover a real point on the stroke.
    const point = await edge.evaluate((element) => {
      const path = element as SVGPathElement;
      const local = path.getPointAtLength(path.getTotalLength() / 2);
      const matrix = path.getScreenCTM();
      if (!matrix) return null;
      return { x: local.x * matrix.a + local.y * matrix.c + matrix.e, y: local.x * matrix.b + local.y * matrix.d + matrix.f };
    });
    if (!point) throw new Error("edge has no transform");
    await page.mouse.move(point.x, point.y);
    await page.mouse.move(point.x + 1, point.y);
    await page.waitForTimeout(150);
    const tip = page.getByTestId("map-edge-tip");
    await expect(tip).toBeVisible();
    await expect(tip).toContainText("conn");
    await expect(tip).toContainText("→");
  });

  test("the theme selector switches between light and dark", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.getByTestId("settings-trigger").click();
    const trigger = page.locator("#settings-theme");
    await trigger.click();
    await page.getByRole("option", { name: "Light" }).click();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
    await trigger.click();
    await page.getByRole("option", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
  });
});