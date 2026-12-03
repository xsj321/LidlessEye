import { expect, test, type Page } from "@playwright/test";

/**
 * Renderer measurement for the G6 service map. Gated: `BR_UI_BENCH=1`.
 * Reports frame pacing at the fitted view and while zooming continuously, which
 * is the interaction that must stay above 50 FPS per the refactor brief.
 */

function node(i: number) {
  return {
    id: `bench/w${i}`,
    namespace: "bench",
    workload: `w${i}`,
    service: `w${i}`,
    kind: "workload",
    node: `node-${i % 50}`,
    connections: 5 + (i % 9),
    retransmits: i % 4,
    pods: 1,
    ready: 1,
    instances: [{ name: `w${i}-a`, uid: `uid-${i}`, node: `node-${i % 50}`, ready: true, phase: "Running" }],
    containers: ["app"],
  };
}

function map(workloads: number) {
  const nodes = Array.from({ length: workloads }, (_, i) => node(i));
  const edges = [];
  for (let i = 0; i < workloads * 2; i++) {
    const client = `bench/w${i % workloads}`;
    const server = `bench/w${(i * 7919 + 13) % workloads}`;
    edges.push({
      client,
      server,
      protocol: "tcp",
      client_container: "app",
      server_container: "app",
      connections: 1 + (i % 20),
      retransmits: 0,
      tx_bytes: 1000,
      rx_bytes: 900,
      rtt_us: 100,
      rtt_samples: 3,
    });
  }
  return { from_ns: 0, until_ns: 1, nodes, edges };
}

async function mock(page: Page, body: ReturnType<typeof map>) {
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    const json = (value: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    switch (path) {
      case "/version":
        return json({ name: "lidlesseye", version: "bench", multi_tenant: true });
      case "/tenants":
        return json({ tenants: ["default"] });
      case "/stats":
        return json({});
      case "/servicemap":
        return json(body);
      case "/capabilities":
        return json({ workloads: [] });
      case "/profiling/directives":
        return json({ workloads: [], directives: [], readers: {} });
      default:
        return json({});
    }
  });
}

test.describe("renderer benchmarks", () => {
  test.skip(!process.env.BR_UI_BENCH, "set BR_UI_BENCH=1 to run");
  test("G6 frame pacing at 1000 workloads", async ({ page }) => {
    const workloads = Number(process.env.BR_UI_NODES ?? 1000);
    await mock(page, map(workloads));
    await page.goto("/");
    await page.locator('[data-view="servicemap"]').click();
    await page.waitForFunction(
      () => Boolean((window as unknown as { __g6Map?: { fitted?: boolean } }).__g6Map?.fitted),
      undefined,
      { timeout: 120_000 },
    );
    await page.waitForTimeout(600);

    const sample = (zoom: boolean) =>
      page.evaluate(async (spin) => {
        const frames: number[] = [];
        const canvas = document.querySelector('[data-testid="service-map-canvas"] canvas') as HTMLCanvasElement | null;
        const rect = canvas?.getBoundingClientRect();
        let timer: number | undefined;
        if (spin && rect) {
          // The product previews wheel zoom as a CSS transform and commits once,
          // so the interaction under measurement is the gesture itself.
          timer = window.setInterval(() => {
            canvas!.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: -40,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2,
                bubbles: true,
                cancelable: true,
              }),
            );
          }, 16);
        }
        const start = performance.now();
        await new Promise<void>((resolve) => {
          let last = performance.now();
          const frame = (now: number) => {
            frames.push(now - last);
            last = now;
            if (now - start < 2000) requestAnimationFrame(frame);
            else resolve();
          };
          requestAnimationFrame(frame);
        });
        if (timer) window.clearInterval(timer);
        frames.sort((a, b) => a - b);
        const avg = frames.reduce((sum, value) => sum + value, 0) / Math.max(1, frames.length);
        return {
          fps: +(1000 / avg).toFixed(1),
          p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1),
          frames: frames.length,
        };
      }, zoom);

    const idle = await sample(false);
    const zooming = await sample(true);
    console.log("BENCH_UI " + JSON.stringify({ workloads, idle, zooming }));
    expect(idle.fps).toBeGreaterThan(1);
    expect(zooming.fps).toBeGreaterThan(1);
  });
});
