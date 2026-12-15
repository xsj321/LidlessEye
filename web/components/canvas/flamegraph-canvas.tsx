"use client";

import { useCallback } from "react";
import type { ReactNode } from "react";

import { GraphWorkspace } from "@/components/analysis/graph-workspace";
import { Flamegraph, setFlamegraphPalette } from "@/lib/canvas/flamegraph";
import type { RendererFactory } from "@/lib/analysis/renderer";
import { useSettings } from "@/lib/settings";
import type { DiffPayload, FlamegraphPayload } from "@/lib/types";

/**
 * The canvas flamegraph, plugged into the shared analysis shell.
 *
 * The factory keeps a stable identity while the palette is unchanged: the
 * shell builds the renderer once, and a new function on every render would
 * tear down the canvas (and its zoom, selection and hover) on every keystroke
 * in the search box.
 *
 * The module palette has to be applied before the renderer is built and
 * `setData` caches its per-frame colours — a parent `useEffect` ran after the
 * child's mount effect and left the first paint in the default cool palette.
 */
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
  const settings = useSettings();
  const palette = settings.flamegraphPalette;
  const createRenderer = useCallback<RendererFactory>(
    (canvas, scroll, callbacks) => {
      setFlamegraphPalette(palette);
      return new Flamegraph(canvas, scroll, callbacks);
    },
    [palette],
  );

  // Keyed on the palette because the renderer caches per-frame colours; a
  // palette change rebuilds it with a fresh cache (the factory above installs
  // the new palette before construction).
  return (
    <GraphWorkspace
      key={palette}
      payload={payload}
      createRenderer={createRenderer}
      fileStem={fileStem}
      header={header}
    />
  );
}
