"use client";

import { useEffect, useRef } from "react";

/**
 * Renderer benchmark harness (not a product screen). Same synthetic node counts
 * as `e2e/bench.spec.ts`, rendered by Sigma.js to compare raw graph throughput
 * with the G6 card map. Nodes are plain points here: the card/port geometry the
 * product needs is not part of this measurement.
 */

export default function SigmaBench() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    let renderer: { kill(): void } | null = null;
    void (async () => {
      const [{ default: Sigma }, { default: Graph }] = await Promise.all([
        import("sigma"),
        import("graphology"),
      ]);
      if (disposed || !host.current) return;
      const params = new URLSearchParams(window.location.search);
      const count = Number(params.get("n") ?? 1000);
      const graph = new Graph({ multi: true });
      for (let i = 0; i < count; i++) {
        graph.addNode(`n${i}`, {
          x: (i % 50) * 10,
          y: Math.floor(i / 50) * 10,
          size: 3,
          label: `w${i}`,
          color: "#38bdf8",
        });
      }
      for (let i = 0; i < count * 2; i++) {
        graph.addEdge(`n${i % count}`, `n${(i * 7919 + 13) % count}`, {
          color: "#475569",
          size: 1,
        });
      }
      const instance = new Sigma(graph, host.current);
      renderer = instance;
      (window as unknown as { __sigmaBench?: unknown }).__sigmaBench = { graph, renderer: instance, count };
    })();
    return () => {
      disposed = true;
      renderer?.kill();
    };
  }, []);

  return <div ref={host} data-testid="sigma-bench" style={{ position: "fixed", inset: 0 }} />;
}
