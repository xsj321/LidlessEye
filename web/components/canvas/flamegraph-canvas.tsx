"use client";

import { useCallback, useEffect } from "react";
import type { ReactNode } from "react";

import { GraphWorkspace } from "@/components/analysis/graph-workspace";
import { Flamegraph, setFlamegraphPalette } from "@/lib/canvas/flamegraph";
import type { RendererFactory } from "@/lib/analysis/renderer";
import { useSettings } from "@/lib/settings";
import type { DiffPayload, FlamegraphPayload } from "@/lib/types";

/**
 * The canvas flamegraph, plugged into the shared analysis shell.
 *
 * The factory has to keep a stable identity: the shell builds the renderer
 * once, and a new function on every render would tear down the canvas (and its
 * zoom, selection and hover) on every keystroke in the search box.
 */
const createFlamegraph: RendererFactory = (canvas, scroll, callbacks) =>
  new Flamegraph(canvas, scroll, callbacks);

export function FlamegraphCanvas({
  payload,
  fileStem = "lidlesseye-flamegraph",
  header,
}: {
  payload: FlamegraphPayload | DiffPayload;
  /** Base name for the SVG/JSON exports. */
  fileStem?: string;
  /** Strip above the toolbar, e.g. the compare A/B summary. */
  header?: ReactNode;
}) {
  const stable = useCallback(createFlamegraph, []);
  const settings = useSettings();
  const palette = settings.flamegraphPalette;

  // The renderer reads the palette module-level (it caches per-frame colours),
  // so it has to be in place before the canvas paints. The shell is keyed on
  // the palette below, which rebuilds the renderer with a fresh colour cache.
  useEffect(() => {
    setFlamegraphPalette(palette);
  }, [palette]);

  return (
    <GraphWorkspace
      key={palette}
      payload={payload}
      createRenderer={stable}
      fileStem={fileStem}
      header={header}
    />
  );
}
