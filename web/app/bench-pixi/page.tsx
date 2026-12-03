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

      const edges = new Graphics();
      for (let i = 0; i < count * 2; i++) {
        const a = i % count;
        const b = (i * 7919 + 13) % count;
        edges.moveTo((a % 50) * 40 + 20, Math.floor(a / 50) * 40 + 10);
        edges.lineTo((b % 50) * 40 + 20, Math.floor(b / 50) * 40 + 10);
      }
      edges.stroke({ width: 1, color: 0x475569, alpha: 0.6 });
      scene.addChild(edges);

      const nodes = new Graphics();
      for (let i = 0; i < count; i++) {
        nodes.rect((i % 50) * 40, Math.floor(i / 50) * 40, 36, 22).fill(0x38bdf8);
      }
      scene.addChild(nodes);
      scene.position.set(40, 40);

      app = instance;
      (window as unknown as { __pixiBench?: unknown }).__pixiBench = { app: instance, scene, count };
    })();
    return () => {
      disposed = true;
      app?.destroy(true);
    };
  }, []);

  return <div ref={host} data-testid="pixi-bench" style={{ position: "fixed", inset: 0 }} />;
}
