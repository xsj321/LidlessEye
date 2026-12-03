import { expect, test } from "@playwright/test";

/**
 * Cross-renderer comparison harness. Gated by `BR_RENDERER_BENCH=1`.
 *
 * G6 numbers come from `e2e/bench.spec.ts` on the real product map; this spec
 * measures Sigma.js on the same node/edge counts with point nodes. The numbers
 * are therefore an upper bound for Sigma, not a like-for-like card comparison.
 */

test.describe("renderer comparison", () => {
  test.skip(!process.env.BR_RENDERER_BENCH, "set BR_RENDERER_BENCH=1 to run");
  test("sigma frame pacing", async ({ page }) => {
    const nodes = Number(process.env.BR_RENDERER_NODES ?? 1000);
    await page.goto(`/bench-sigma?n=${nodes}`);
    await page.waitForFunction(() => Boolean((window as unknown as { __sigmaBench?: unknown }).__sigmaBench), undefined, {
      timeout: 120_000,
    });
    await page.waitForTimeout(500);

    const sample = (spin: boolean) =>
      page.evaluate(async (zoom) => {
        const bench = (window as unknown as {
          __sigmaBench: { renderer: { getCamera(): { animate(state: { ratio: number }, options: { duration: number }): void } } };
        }).__sigmaBench;
        const frames: number[] = [];
        let timer: number | undefined;
        if (zoom) {
          timer = window.setInterval(() => {
            bench.renderer.getCamera().animate({ ratio: 1.02 }, { duration: 16 });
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
        return { fps: +(1000 / avg).toFixed(1), p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1), frames: frames.length };
      }, spin);

    const idle = await sample(false);
    const zooming = await sample(true);
    console.log("BENCH_SIGMA " + JSON.stringify({ nodes, idle, zooming }));
    expect(idle.fps).toBeGreaterThan(1);
    expect(zooming.fps).toBeGreaterThan(1);
  });

  test("pixi frame pacing", async ({ page }) => {
    const nodes = Number(process.env.BR_RENDERER_NODES ?? 1000);
    await page.goto(`/bench-pixi?n=${nodes}`);
    await page.waitForFunction(() => Boolean((window as unknown as { __pixiBench?: unknown }).__pixiBench), undefined, {
      timeout: 120_000,
    });
    await page.waitForTimeout(500);

    const sample = (spin: boolean) =>
      page.evaluate(async (zoom) => {
        const bench = (window as unknown as {
          __pixiBench: { scene: { scale: { set(x: number, y: number): void; x: number } } };
        }).__pixiBench;
        const frames: number[] = [];
        let timer: number | undefined;
        let scale = 1;
        if (zoom) {
          timer = window.setInterval(() => {
            scale *= 1.002;
            bench.scene.scale.set(scale, scale);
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
        return { fps: +(1000 / avg).toFixed(1), p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1), frames: frames.length };
      }, spin);

    const idle = await sample(false);
    const zooming = await sample(true);
    console.log("BENCH_PIXI " + JSON.stringify({ nodes, idle, zooming }));
    expect(idle.fps).toBeGreaterThan(1);
    expect(zooming.fps).toBeGreaterThan(1);
  });
});
