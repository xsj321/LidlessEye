import { readFileSync, writeFileSync } from "node:fs";

const path = "components/views/service-map/d3-map.tsx";
let s = readFileSync(path, "utf8");

s = s.replace(
  `    const behaviour = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.08, 3])`,
  `    const behaviour = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.08, 3])
      // Dragging is handled with a compositor-only preview below; letting d3
      // re-transform thousands of SVG cards on every pointermove is what made
      // a 10k-node pan run at 5 FPS.
      .filter((event) => (event as Event).type === "wheel")`,
);

s = s.replace(
  `    svg.addEventListener("wheel", onWheel, { passive: false });`,
  `    svg.addEventListener("wheel", onWheel, { passive: false });

    let drag: { x: number; y: number; dx: number; dy: number; k: number; moved: boolean } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      if (target?.closest?.("g[data-node]")) return;
      if (preview !== 1) commit();
      drag = { x: event.clientX, y: event.clientY, dx: 0, dy: 0, k: transformRef.current.k, moved: false };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag) return;
      drag.dx = event.clientX - drag.x;
      drag.dy = event.clientY - drag.y;
      if (!drag.moved) {
        if (Math.hypot(drag.dx, drag.dy) < 4) return;
        drag.moved = true;
        svg.classList.add("d3-panning");
      }
      svg.style.transform = \`translate(\${drag.dx}px, \${drag.dy}px)\`;
    };
    const onPointerUp = () => {
      if (!drag) return;
      const gesture = drag;
      drag = null;
      if (!gesture.moved) return;
      svg.classList.remove("d3-panning");
      svg.style.transform = "";
      select(svg).call(behaviour.translateBy, gesture.dx, gesture.dy);
    };
    svg.addEventListener("pointerdown", onPointerDown);
    svg.addEventListener("pointermove", onPointerMove);
    svg.addEventListener("pointerup", onPointerUp);
    svg.addEventListener("pointercancel", onPointerUp);`,
);

s = s.replace(
  `      svg.removeEventListener("mousemove", onMove);
      svg.removeEventListener("wheel", onWheel);`,
  `      svg.removeEventListener("mousemove", onMove);
      svg.removeEventListener("wheel", onWheel);
      svg.removeEventListener("pointerdown", onPointerDown);
      svg.removeEventListener("pointermove", onPointerMove);
      svg.removeEventListener("pointerup", onPointerUp);
      svg.removeEventListener("pointercancel", onPointerUp);`,
);

// Gesture starts before the callbacks above are declared; the handlers only run
// after mount, so hoist the preview variable declaration is unnecessary.

writeFileSync(path, s);
console.log("pan preview patched");
