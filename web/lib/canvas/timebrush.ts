// Histogram time-range selector.
//
// A small canvas showing sample density over the **domain** — the range chosen
// with the time picker (a relative preset or an absolute from/until). Inside
// that domain a draggable window picks the analysis range: drag the middle to
// move, the edges to resize, or empty space to draw a new window. When the
// window still covers the whole domain there is nothing to move, so a drag
// inside starts a new selection instead (zoom, then pan).
//
// The component never fetches: the dashboard feeds it the histogram (from
// /api/v1/timeseries over the domain) and the selection, and reacts to
// `onChange` — fired once per gesture, on pointer-up, not during the drag.
// `onPreview` fires during the gesture so the readout above the canvas can
// follow the handle without a server round-trip.

import {
  formatClock,
  formatClockRange,
  formatDayMonth,
  formatDuration,
} from "@/lib/format";
import type { TimeseriesPayload } from "@/lib/types";

const HEIGHT = 68; // css px: bars + axis labels + head room
const BAR_TOP = 8;
const BAR_BOTTOM = 48;
const HANDLE_PX = 8; // grabable width of each edge, in css px
const MIN_SPAN_FRACTION = 1 / 300; // of the domain; below this resizing stops

interface Span {
  from: number;
  until: number;
}

export interface Histogram {
  from_ns: number;
  until_ns: number;
  step_ns: number;
  totals: number[];
}

/**
 * The bucketed bar that contains `ns`, in the histogram's own time span.
 *
 * Buckets are rounded on the server, so the histogram span can be wider than
 * the domain shown on screen. The index therefore has to come from the time
 * under the cursor rather than from a fraction of the canvas width.
 */
export function bucketAtTime(
  hist: Histogram,
  ns: number,
): { index: number; from: number; until: number } | null {
  const bars = hist.totals.length;
  if (!bars) return null;
  const step = hist.step_ns > 0 ? hist.step_ns : (hist.until_ns - hist.from_ns) / bars;
  if (!(step > 0)) return null;
  const index = clamp(Math.floor((ns - hist.from_ns) / step), 0, bars - 1);
  return {
    index,
    from: hist.from_ns + index * step,
    until: hist.from_ns + (index + 1) * step,
  };
}

/**
 * What the pointer is over: the instant under the cursor plus the bucket that
 * contains it. `count` is `null` when the histogram has no bars, so the readout
 * can say "1,204" only when there is a number to say.
 */
export interface BrushHover {
  ns: number;
  bucketFrom: number;
  bucketUntil: number;
  count: number | null;
}

export interface TimeBrushOptions {
  onChange?: (from: number, until: number) => void;
  onPreview?: (from: number | null, until: number | null) => void;
  onHover?: (hover: BrushHover | null) => void;
  /** Element whose width drives the canvas. Defaults to the canvas parent. */
  host?: HTMLElement;
}

type DragMode = "move" | "resizeL" | "resizeR" | "create";

interface Drag {
  mode: DragMode;
  anchorNs: number;
  grabNs: number;
  startSel: Span;
  moved: boolean;
}

export class TimeBrush {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly host: HTMLElement;
  private readonly onChange: (from: number, until: number) => void;
  private readonly onPreview: (from: number | null, until: number | null) => void;
  private readonly onHover: (hover: BrushHover | null) => void;

  private domain: Span | null = null;
  private histogram: Histogram | null = null;
  private sel: Span | null = null;
  private drag: Drag | null = null;
  /** Cursor position in css px, or null when the pointer is elsewhere. */
  private hoverPx: number | null = null;
  /** Last bucket reported, so a pixel-wide move does not re-render React. */
  private lastHover: BrushHover | null = null;
  private resizeObserver: ResizeObserver | null;
  private capturedPointerId: number | null = null;
  private readonly onPointerDownBound: (event: PointerEvent) => void;
  private readonly onPointerMoveBound: (event: PointerEvent) => void;
  private readonly onPointerUpBound: (event: PointerEvent) => void;
  private readonly onPointerCancelBound: () => void;
  private readonly onPointerLeaveBound: () => void;

  constructor(canvas: HTMLCanvasElement, options: TimeBrushOptions = {}) {
    this.canvas = canvas;
    // Measure and observe the host, never the canvas itself: draw() sets the
    // canvas backing width, and writing its inline `style.width` used to pin
    // it to a fixed px value. Observing a self-pinned canvas means the observer
    // never fires again once the parent grows, leaving the histogram stuck at
    // a fraction of the available width. The host is a plain block element
    // whose width always tracks the layout, so it is the correct source.
    this.host = options.host ?? canvas.parentElement ?? canvas;
    this.onChange = options.onChange ?? (() => {});
    this.onPreview = options.onPreview ?? (() => {});
    this.onHover = options.onHover ?? (() => {});
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;

    this.onPointerDownBound = (event) => this.onPointerDown(event);
    this.onPointerMoveBound = (event) => this.onPointerMove(event);
    this.onPointerUpBound = (event) => this.onPointerUp(event);
    this.onPointerCancelBound = () => this.onPointerCancel();
    this.onPointerLeaveBound = () => {
      if (!this.drag) canvas.style.cursor = "";
      this.hoverPx = null;
      this.lastHover = null;
      this.draw();
      this.onHover(null);
    };
    canvas.addEventListener("pointerdown", this.onPointerDownBound);
    canvas.addEventListener("pointermove", this.onPointerMoveBound);
    canvas.addEventListener("pointerup", this.onPointerUpBound);
    canvas.addEventListener("pointercancel", this.onPointerCancelBound);
    canvas.addEventListener("pointerleave", this.onPointerLeaveBound);

    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(this.host);
  }

  destroy() {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.canvas.removeEventListener("pointerdown", this.onPointerDownBound);
    this.canvas.removeEventListener("pointermove", this.onPointerMoveBound);
    this.canvas.removeEventListener("pointerup", this.onPointerUpBound);
    this.canvas.removeEventListener("pointercancel", this.onPointerCancelBound);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeaveBound);
    this.releasePointer();
    this.drag = null;
    this.hoverPx = null;
    this.lastHover = null;
    delete this.canvas.dataset.drag;
    this.canvas.style.cursor = "";
    this.onHover(null);
  }

  /** Release the pointer capture taken on down; harmless when none is held. */
  private releasePointer() {
    const id = this.capturedPointerId;
    if (id === null) return;
    this.capturedPointerId = null;
    try {
      this.canvas.releasePointerCapture(id);
    } catch {
      /* the pointer is already gone */
    }
  }

  /** The range the bracket may slide in; also what the histogram spans. */
  setDomain(from: number, until: number) {
    this.domain = { from, until };
    this.draw();
  }

  /** Bucket totals from /api/v1/timeseries, summed over its series. */
  setHistogram(payload: TimeseriesPayload | null | undefined) {
    if (!payload) {
      this.histogram = null;
      this.draw();
      return;
    }
    const buckets = payload.series?.[0]?.points?.length ?? 0;
    const totals = new Array<number>(buckets).fill(0);
    for (const series of payload.series ?? []) {
      for (let i = 0; i < buckets; i += 1) totals[i] += series.points?.[i] ?? 0;
    }
    this.histogram = {
      from_ns: payload.from_ns,
      until_ns: payload.until_ns,
      step_ns: payload.step_ns,
      totals,
    };
    this.draw();
  }

  /** External selection update (picker, hash, auto-refresh). */
  setSelection(from: number, until: number) {
    this.sel = { from, until };
    this.draw();
  }

  selection(): Span | null {
    return this.sel ? { ...this.sel } : null;
  }

  // ---- geometry ---------------------------------------------------------

  private plotWidth() {
    // The canvas fills its host via CSS `width:100%`; the backing store is
    // sized from the host so the drawing always spans the full available width.
    return Math.max(10, this.host.clientWidth);
  }

  private xFor(ns: number) {
    const { from, until } = this.domain!;
    return ((ns - from) / (until - from)) * this.plotWidth();
  }

  private nsFor(px: number) {
    const { from, until } = this.domain!;
    return from + (px / this.plotWidth()) * (until - from);
  }

  /**
   * The bucket under `px`. The time under the cursor is derived from the
   * domain (which is what the axis and the selection use), and the bucket is
   * the one whose own span contains that time. Bars are painted at the same
   * time coordinates, so the cursor, the bar and its label agree even when
   * server-rounded histogram buckets extend beyond the domain.
   */
  private hoverAt(px: number): BrushHover | null {
    if (!this.domain) return null;
    const width = this.plotWidth();
    const ns = clamp(this.nsFor(clamp(px, 0, width)), this.domain.from, this.domain.until);
    const hist = this.histogram;
    const bucket = hist ? bucketAtTime(hist, ns) : null;
    if (!hist || !bucket) return { ns, bucketFrom: ns, bucketUntil: ns, count: null };
    return {
      ns,
      bucketFrom: bucket.from,
      bucketUntil: bucket.until,
      count: hist.totals[bucket.index] ?? 0,
    };
  }

  private minSpan() {
    if (!this.domain) return 1e9;
    return Math.max(1e9, (this.domain.until - this.domain.from) * MIN_SPAN_FRACTION);
  }

  private edgePx() {
    return {
      left: this.xFor(this.sel!.from),
      right: this.xFor(this.sel!.until),
    };
  }

  /** Is the window still the whole domain? Then a drag must select, not move. */
  private coversDomain() {
    if (!this.domain || !this.sel) return true;
    return (
      this.sel.until - this.sel.from >= (this.domain.until - this.domain.from) * 0.999
    );
  }

  // ---- interaction ------------------------------------------------------

  private onPointerDown(event: PointerEvent) {
    if (!this.domain || !this.sel) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const { left, right } = this.edgePx();
    this.capturedPointerId = event.pointerId;
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    let mode: DragMode;
    if (Math.abs(px - left) <= HANDLE_PX) mode = "resizeL";
    else if (Math.abs(px - right) <= HANDLE_PX) mode = "resizeR";
    else if (px > left && px < right && !this.coversDomain()) mode = "move";
    else mode = "create";
    this.drag = {
      mode,
      anchorNs: this.nsFor(px),
      grabNs: this.nsFor(px),
      startSel: { ...this.sel },
      moved: false,
    };
    this.canvas.dataset.drag = mode;
    this.canvas.style.cursor = mode === "create" ? "crosshair" : "ew-resize";
    this.hoverPx = null;
    this.onHover(null);
  }

  private onPointerMove(event: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    if (!this.drag) {
      if (!this.domain || !this.sel) return;
      const { left, right } = this.edgePx();
      const near = Math.abs(px - left) <= HANDLE_PX || Math.abs(px - right) <= HANDLE_PX;
      const inside = px > left && px < right && !this.coversDomain();
      this.canvas.style.cursor = near ? "ew-resize" : inside ? "grab" : "crosshair";
      // A guide line under the cursor turns the brush from a slider into a
      // chart you can read: the readout above reports the bucket it points at.
      this.hoverPx = px;
      this.draw();
      // Report per bucket, not per pixel: the readout is about the bar under
      // the cursor, and a new object per mouse move re-renders the row.
      const hover = this.hoverAt(px);
      if (hover && hover.bucketFrom !== this.lastHover?.bucketFrom) {
        this.lastHover = hover;
        this.onHover(hover);
      } else if (!hover) {
        this.lastHover = null;
        this.onHover(null);
      }
      return;
    }
    if (Math.abs(px - this.xFor(this.drag.anchorNs)) > 3) this.drag.moved = true;
    const ns = clamp(this.nsFor(px), this.domain!.from, this.domain!.until);
    const start = this.drag.startSel;
    const min = this.minSpan();

    if (this.drag.mode === "move") {
      const span = start.until - start.from;
      const shift = ns - this.drag.grabNs;
      let from = start.from + shift;
      from = clamp(from, this.domain!.from, this.domain!.until - span);
      this.sel = { from, until: from + span };
    } else if (this.drag.mode === "resizeL") {
      this.sel = {
        from: clamp(Math.min(ns, start.until - min), this.domain!.from, start.until - min),
        until: start.until,
      };
    } else if (this.drag.mode === "resizeR") {
      this.sel = {
        from: start.from,
        until: clamp(Math.max(ns, start.from + min), start.from + min, this.domain!.until),
      };
    } else {
      // create: bracket between the anchor and the pointer
      let from = Math.min(this.drag.anchorNs, ns);
      let until = Math.max(this.drag.anchorNs, ns);
      if (until - from < min) {
        const mid = (from + until) / 2;
        from = mid - min / 2;
        until = mid + min / 2;
      }
      this.sel = {
        from: clamp(from, this.domain!.from, this.domain!.until - min),
        until: clamp(until, this.domain!.from + min, this.domain!.until),
      };
    }
    this.draw();
    this.onPreview(Math.round(this.sel.from), Math.round(this.sel.until));
  }

  private onPointerUp(event: PointerEvent) {
    this.releasePointer();
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    delete this.canvas.dataset.drag;
    this.canvas.style.cursor = "";
    // A plain click inside a narrowed window jumps, keeping the span; a click
    // while the window covers everything has nowhere to go, so it is ignored.
    if (drag.mode === "create" && !drag.moved && !this.coversDomain()) {
      const rect = this.canvas.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const ns = clamp(this.nsFor(px), this.domain!.from, this.domain!.until);
      const span = drag.startSel.until - drag.startSel.from;
      let from = ns - span / 2;
      from = clamp(from, this.domain!.from, this.domain!.until - span);
      this.sel = { from, until: from + span };
    }
    this.draw();
    if (this.sel) this.onChange(Math.round(this.sel.from), Math.round(this.sel.until));
  }

  /** The browser took the pointer away (OS gesture, tab switch, ...). */
  private onPointerCancel() {
    this.releasePointer();
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    this.sel = { ...drag.startSel };
    delete this.canvas.dataset.drag;
    this.canvas.style.cursor = "";
    this.onPreview(null, null);
    this.draw();
  }

  // ---- painting ---------------------------------------------------------

  draw() {
    const width = this.plotWidth();
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * dpr)) {
      this.canvas.width = Math.round(width * dpr);
    }
    // Keep the CSS width fluid. Never pin it to a px value: the canvas must
    // keep filling its host at every width (drawer resize, view switch,
    // window resize). Only the backing store is sized in device pixels.
    this.canvas.style.width = "100%";
    this.canvas.height = Math.round(HEIGHT * dpr);
    this.canvas.style.height = `${HEIGHT}px`;
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, HEIGHT);

    // The readout above the canvas is React's; these attributes are what the
    // smoke test asserts on, so they stay here next to the geometry.
    if (this.sel) {
      this.canvas.dataset.from = String(this.sel.from);
      this.canvas.dataset.until = String(this.sel.until);
    }
    if (!this.domain) return;

    const { left, right } = this.sel ? this.edgePx() : { left: -1, right: -1 };
    const barBottom = BAR_BOTTOM;
    const barTop = BAR_TOP;
    const barHeight = barBottom - barTop;

    // Histogram bars: muted outside the window, accent inside.
    const hist = this.histogram;
    let max = 0;
    if (hist) {
      for (const total of hist.totals) if (total > max) max = total;
    }
    if (hist && max > 0) {
      const bars = hist.totals.length;
      const step =
        hist.step_ns > 0 ? hist.step_ns : (hist.until_ns - hist.from_ns) / bars;
      const domainSpan = this.domain.until - this.domain.from;
      if (step > 0 && domainSpan > 0) {
        // Bars sit at their real bucket times on the domain axis, so a bucket
        // that starts before the domain is clipped and one that ends after it
        // runs off the edge instead of being stretched across the canvas.
        const barW = Math.max(1, (step / domainSpan) * width - 0.5);
        for (let i = 0; i < bars; i += 1) {
          const value = hist.totals[i];
          if (value <= 0) continue;
          const x = this.xFor(hist.from_ns + i * step);
          if (x > width || x + barW < 0) continue;
          const h = Math.max(1, (value / max) * barHeight);
          const inWindow = this.sel && x + barW > left && x < right;
          ctx.fillStyle = inWindow ? "rgba(242,166,90,0.75)" : "rgba(107,167,247,0.30)";
          ctx.fillRect(x, barBottom - h, barW, h);
        }
      }
    } else {
      ctx.fillStyle = "#6b7585";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("no samples in this range", width / 2, barBottom - barHeight / 2);
      ctx.textAlign = "left";
    }

    if (this.hoverPx !== null && this.hoverPx >= 0 && this.hoverPx <= width) {
      ctx.strokeStyle = "rgba(226, 232, 240, 0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(this.hoverPx) + 0.5, barTop - 4);
      ctx.lineTo(Math.round(this.hoverPx) + 0.5, barBottom + 4);
      ctx.stroke();
    }

    if (!this.sel) return;

    // Window: soft fill, hard edges, handles on the edges.
    ctx.fillStyle = "rgba(242,166,90,0.10)";
    ctx.fillRect(left, barTop - 4, right - left, barBottom - barTop + 8);
    ctx.strokeStyle = "rgba(242,166,90,0.85)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(left + 0.5, barTop - 4);
    ctx.lineTo(left + 0.5, barBottom + 4);
    ctx.moveTo(right - 0.5, barTop - 4);
    ctx.lineTo(right - 0.5, barBottom + 4);
    ctx.stroke();
    for (const x of [left, right]) {
      ctx.fillStyle = "rgba(242,166,90,0.9)";
      const handleW = 6;
      roundRect(ctx, x - handleW / 2, barBottom - 10, handleW, 20, 3);
      ctx.fill();
      ctx.fillStyle = "#0e1014";
      ctx.fillRect(x - 0.5, barBottom - 5, 1, 10);
    }

    // Axis: domain ends plus a mid tick, so the window has landmarks. A range
    // longer than a day would print the same clock three times, so it prints
    // dates instead.
    const axisLabel =
      this.domain.until - this.domain.from > 86_400e9
        ? formatDayMonth
        : formatClock;
    ctx.fillStyle = "#6b7585";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(axisLabel(this.domain.from), 2, HEIGHT - 6);
    ctx.textAlign = "right";
    ctx.fillText(axisLabel(this.domain.until), width - 2, HEIGHT - 6);
    ctx.textAlign = "center";
    ctx.fillText(
      axisLabel((this.domain.from + this.domain.until) / 2),
      width / 2,
      HEIGHT - 6,
    );
    ctx.textAlign = "left";
  }
}

/** `12:04:11 → 12:19:30 · 15m20s`, or an em dash before the first selection. */
export function selectionText(sel: Span | null): string {
  if (!sel) return "–";
  return `${formatClockRange(sel.from, sel.until)} · ${formatDuration(
    sel.until - sel.from,
  )}`;
}

export function domainText(domain: Span): string {
  return `of ${formatClockRange(domain.from, domain.until)}`;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
