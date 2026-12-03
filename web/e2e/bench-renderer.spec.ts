import { expect, test } from "@playwright/test";

/**
 * Cross-renderer comparison harness. Gated by `BR_RENDERER_BENCH=1`.
 *
 * G6 numbers come from `e2e/bench.spec.ts` on the real product map. Sigma is a
 * point renderer, so its run stays a primitive upper bound. PixiJS can draw
 * card geometry, so `BR_RENDERER_MODE=cards` runs it with 232 px cards, two
 * container rows, ports and labels — the same furniture the G6 map draws.
 */

test.describe("renderer comparison", () => {
  test.skip(!process.env.BR_RENDERER_BENCH, "set BR_RENDERER_BENCH=1 to run");

  const measure = (page: import("@playwright/test").Page, spin: boolean | "zoom" | "pan") =>
    page.evaluate(async (active) => {
      const bench = (window as unknown as {
        __pixiBench: { scene: { scale: { set(x: number, y: number): void; x: number }; position: { x: number } } };
      }).__pixiBench;
      const frames: number[] = [];
      let timer: number | undefined;
      let scale = 1;
      if (active) {
        timer = window.setInterval(() => {
          if (active === "zoom") {
            scale *= 1.002;
            bench.scene.scale.set(scale, scale);
          } else {
            bench.scene.position.x += 2;
          }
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
    }, spin);

  test("sigma frame pacing", async ({ page }) => {
    const nodes = Number(process.env.BR_RENDERER_NODES ?? 1000);
    await page.goto(`/bench-sigma?n=${nodes}`);
    await page.waitForFunction(
      () => Boolean((window as unknown as { __sigmaBench?: unknown }).__sigmaBench),
      undefined,
      { timeout: 120_000 },
    );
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
        return {
          fps: +(1000 / avg).toFixed(1),
          p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1),
          frames: frames.length,
        };
      }, spin);

    const idle = await sample(false);
    const zooming = await sample(true);
    console.log("BENCH_SIGMA " + JSON.stringify({ nodes, idle, zooming }));
    expect(idle.fps).toBeGreaterThan(1);
    expect(zooming.fps).toBeGreaterThan(1);
  });

  test("pixi frame pacing", async ({ page }) => {
    const nodes = Number(process.env.BR_RENDERER_NODES ?? 1000);
    const mode = process.env.BR_RENDERER_MODE === "cards" ? "cards" : "primitives";
    await page.goto(`/bench-pixi?n=${nodes}&mode=${mode}`);
    await page.waitForFunction(
      () => Boolean((window as unknown as { __pixiBench?: unknown }).__pixiBench),
      undefined,
      { timeout: 120_000 },
    );
    await page.waitForTimeout(500);

    const info = await page.evaluate(() => {
      const bench = (window as unknown as {
        __pixiBench: { mode: string; firstFrameMs: number; count: number };
      }).__pixiBench;
      return { mode: bench.mode, firstFrameMs: +bench.firstFrameMs.toFixed(1), count: bench.count };
    });
    const idle = await measure(page, false);
    const zooming = await measure(page, "zoom" as never);
    const panning = await measure(page, "pan" as never);
    console.log("BENCH_PIXI " + JSON.stringify({ nodes, ...info, idle, zooming, panning }));
    expect(idle.fps).toBeGreaterThan(1);
    expect(zooming.fps).toBeGreaterThan(1);
    expect(panning.fps).toBeGreaterThan(1);
  });
});
