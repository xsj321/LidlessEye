"use client";

import { useEffect, useRef } from "react";

/**
 * Renderer benchmark harness (not a product screen). Same synthetic node counts
 * as the G6 and Sigma harnesses, drawn as primitives: one rectangle per node,
 * one line per edge. Card labels, ports and hit testing are not part of this
 * measurement, so it is an upper bound for PixiJS, not a product renderer.
 */

export default function PixiBench() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    let app: { destroy(removeCanvas?: boolean): void } | null = null;
    void (async () => {
      const { Application, Container, Graphics } = await import("pixi.js");
      if (disposed || !host.current) return;
      const startedAt = performance.now();
      const params = new URLSearchParams(window.location.search);
      const count = Number(params.get("n") ?? 1000);
      const instance = new Application();
      await instance.init({
        resizeTo: window,
        antialias: false,
        background: "#0b1220",
        autoStart: true,
      });
      if (disposed) {
        instance.destroy(true);
        return;
      }
      host.current.appendChild(instance.canvas);

      const scene = new Container();
      instance.stage.addChild(scene);

      const cards = params.get("mode") === "cards";
      const nodeW = cards ? 232 : 36;
      const nodeH = cards ? 88 : 22;
      const gapX = cards ? 272 : 40;
      const gapY = cards ? 128 : 40;
      const columns = cards ? 8 : 50;
      const at = (i: number) => [
        (i % columns) * gapX,
        Math.floor(i / columns) * gapY,
      ] as const;

      const edges = new Graphics();
      for (let i = 0; i < count * 2; i++) {
        const a = i % count;
        const b = (i * 7919 + 13) % count;
        const [ax, ay] = at(a);
        const [bx, by] = at(b);
        edges.moveTo(ax + nodeW, ay + nodeH / 2);
        edges.lineTo(bx, by + nodeH / 2);
      }
      edges.stroke({ width: 1, color: 0x475569, alpha: 0.6 });
      scene.addChild(edges);

      const nodes = new Graphics();
      for (let i = 0; i < count; i++) {
        const [x, y] = at(i);
        if (cards) {
          nodes
            .roundRect(x, y, nodeW, nodeH, 8)
            .fill(0x172033)
            .stroke({ width: 1.2, color: 0x475569 });
          // Two container rows and their ports, the same geometry the G6
          // cards use.
          nodes.circle(x, y + 22, 3.5).fill(0x94a3b8);
          nodes.circle(x + nodeW, y + 22, 3.5).fill(0x94a3b8);
          nodes.rect(x + 10, y + 44, nodeW - 20, 16).fill(0x223047);
          nodes.rect(x + 10, y + 66, nodeW - 40, 16).fill(0x223047);
        } else {
          nodes.rect(x, y, nodeW, nodeH).fill(0x38bdf8);
        }
      }
      scene.addChild(nodes);

      // Labels are the expensive part of a card renderer: the G6 map draws
      // them on the same canvas, so the comparison keeps them.
      if (cards) {
        const { Text } = await import("pixi.js");
        const labels = new Container();
        for (let i = 0; i < count; i++) {
          const [x, y] = at(i);
          const text = new Text({
            text: `workload-${i}`,
            style: { fontSize: 11, fill: 0xe2e8f0, fontFamily: "ui-sans-serif, system-ui" },
          });
          text.x = x + 10;
          text.y = y + 8;
          labels.addChild(text);
        }
        scene.addChild(labels);
      }
      scene.position.set(40, 40);

      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      app = instance;
      (window as unknown as { __pixiBench?: unknown }).__pixiBench = {
        app: instance,
        scene,
        count,
        mode: cards ? "cards" : "primitives",
        firstFrameMs: performance.now() - startedAt,
      };
    })();
    return () => {
      disposed = true;
      app?.destroy(true);
    };
  }, []);

  return <div ref={host} data-testid="pixi-bench" style={{ position: "fixed", inset: 0 }} />;
}
