"use client";

import { useEffect, useRef, useState } from "react";
import { CalendarDays, ChartNoAxesCombined, ChevronDown, ChevronUp, ZoomIn, ZoomOut } from "lucide-react";

import { createPortal } from "react-dom";
import { TimeRangePicker } from "@/components/time-range-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from "@/components/liquid-glass/glass-button-group";
import { GlassDateReel } from "@/components/liquid-glass/glass-date-reel";
import { GlassPopover, GlassPopoverContent, GlassPopoverTrigger } from "@/components/liquid-glass/glass-popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { domainText, selectionText, TimeBrush } from "@/lib/canvas/timebrush";
import type { BrushHover } from "@/lib/canvas/timebrush";
import { formatBytes, formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import {
  fromLocalInput,
  nowNs,
  resolveBaseline,
  resolveDomain,
  resolveWindow,
  toLocalInput,
} from "@/lib/time";
import type { Window } from "@/lib/time";
import type { MapMetric, TimeseriesPayload } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

/** The map's brush plots one of three counters the agent already records. */
const MAP_METRICS: ReadonlyArray<{ value: MapMetric; label: string; noun: string }> = [
  { value: "connections", label: "Connections", noun: "connections" },
  { value: "bytes", label: "Bytes", noun: "bytes" },
  { value: "retransmits", label: "Retransmits", noun: "retransmits" },
];

/**
 * One histogram brush. The class owns the canvas; React owns the readout, and
 * gets the in-progress selection through `onPreview` so the numbers follow the
 * handle instead of waiting for pointer-up.
 */
function Brush({
  label,
  noun,
  bytes = false,
  domain,
  selection,
  histogram,
  onCommit,
  ready,
  t,
}: {
  label: string;
  /** What one bar counts, for the hover readout. */
  noun: string;
  /** Format the bucket total as a byte count rather than a plain number. */
  bytes?: boolean;
  domain: Window;
  selection: Window;
  histogram: TimeseriesPayload | null;
  onCommit: (from: number, until: number) => void;
  ready: boolean;
  t: (key: string) => string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const brushRef = useRef<TimeBrush | null>(null);
  const commitRef = useRef(onCommit);
  const [preview, setPreview] = useState<Window | null>(null);
  const [hover, setHover] = useState<BrushHover | null>(null);

  commitRef.current = onCommit;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const brush = new TimeBrush(canvas, {
      onChange: (from, until) => {
        setPreview(null);
        commitRef.current(from, until);
      },
      onPreview: (from, until) => {
        setPreview(from !== null && until !== null ? { from, until } : null);
      },
      onHover: setHover,
    });
    brushRef.current = brush;
    const appearance = new MutationObserver(() => brush.draw());
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-glass-palette"],
    });
    return () => {
      appearance.disconnect();
      brush.destroy();
      brushRef.current = null;
    };
  }, []);

  // Order matters: the domain defines the coordinate space the selection is
  // painted in, so it has to be set before the selection.
  useEffect(() => {
    brushRef.current?.setDomain(domain.from, domain.until);
  }, [domain.from, domain.until]);

  useEffect(() => {
    brushRef.current?.setSelection(selection.from, selection.until);
  }, [selection.from, selection.until]);

  useEffect(() => {
    brushRef.current?.setHistogram(histogram);
  }, [histogram]);

  const shown = preview ?? selection;

  // Zooming the brush is the timeline's own control: ±2×, anchored on the
  // window's centre, clamped to the domain and to the smallest span the brush
  // will accept. It commits immediately, like dragging does.
  const zoom = (factor: number) => {
    const domainSpan = domain.until - domain.from;
    const min = Math.max(1e9, domainSpan / 300);
    const span = Math.min(domainSpan, Math.max(min, (selection.until - selection.from) * factor));
    const centre = (selection.from + selection.until) / 2;
    const from = Math.min(Math.max(centre - span / 2, domain.from), domain.until - span);
    onCommit(Math.round(from), Math.round(from + span));
  };

  const hoverText = hover
    ? hover.count === null
      ? formatClock(hover.bucketFrom)
      : `${formatClock(hover.bucketFrom)} · ${
          bytes ? formatBytes(hover.count) : `${hover.count.toLocaleString()} ${noun}`
        }`
    : "";

  return (
    <div className="brush glass-surface glass-brush space-y-2 border p-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="brush-label text-xs font-semibold text-foreground">{label}</span>
        <span className="glass-control rounded-full border px-2 py-0.5 font-mono text-xs text-foreground" data-testid="brush-range">
          {ready ? selectionText(shown) : "–"}
        </span>
        <span
          className="font-mono text-xs text-muted-foreground"
          data-role="domain"
        >
          {ready ? domainText(domain) : ""}
        </span>
        <span className="flex-1" />
        {/* Fixed slot: the readout must not shove the controls sideways as the
            pointer crosses buckets. */}
        <span
          className="text-right font-mono text-xs text-muted-foreground tabular-nums lg:min-w-[9.5rem]"
          data-testid="brush-hover"
          aria-live="off"
        >
          {hoverText}
        </span>
        <GlassButtonGroup
          size="sm"
          material="clear"
          surface="liquid"
          tint={0.48}
          className="glass-raised ml-auto bg-(--glass-control-fill) text-foreground [--glass-tint:var(--material-base)]"
          aria-label={label}
        >
          <GlassButtonGroupItem aria-label={t("Zoom the window out")} title={t("Zoom the window out")} onClick={() => zoom(2)}>
            <ZoomOut />
          </GlassButtonGroupItem>
          <GlassButtonGroupItem aria-label={t("Zoom the window in")} title={t("Zoom the window in")} onClick={() => zoom(0.5)}>
            <ZoomIn />
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem title={t("Reset this window to the whole range")} onClick={() => onCommit(domain.from, domain.until)}>
            {t("Full")}
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </div>
      <div className="glass-brush-plot overflow-hidden rounded-xl">
        <canvas ref={canvasRef} className="time-brush" height={68} />
      </div>
    </div>
  );
}

/**
 * The instant a snapshot is taken at.
 *
 * One field, because the width is not a choice: a snapshot is always the minute
 * before the moment you name, so that the readers' buffering cannot make the
 * same moment look different on two pages.
 */
function DateReelButton({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <GlassPopover surface="frosted" tempo="quick">
      <GlassPopoverTrigger aria-label={label} title={label} className="size-8! px-0!">
        <CalendarDays />
      </GlassPopoverTrigger>
      <GlassPopoverContent over="edge" align="start" className="w-fit max-w-[calc(100vw-1rem)] overflow-x-auto">
        <GlassDateReel
          aria-label={label}
          value={value ? value.slice(0, 16) : null}
          onValueChange={(next) => { if (next) onChange(next); }}
          hourCycle={24}
          intro={false}
        />
      </GlassPopoverContent>
    </GlassPopover>
  );
}

function InstantInput({ domain, t }: { domain: Window; t: (key: string) => string }) {
  const at = domain.until;
  return (
    <div className="flex flex-wrap items-center gap-1.5" id="instant-range" data-testid="instant-range">
      <Input
        type="datetime-local"
        step="1"
        className="h-8 w-auto px-2 text-xs"
        value={toLocalInput(at)}
        onChange={(event) => {
          const next = fromLocalInput(event.target.value);
          if (next) dashboardStore.setInstant(next);
        }}
        aria-label={t("Point in time")}
      />
      <DateReelButton
        label={t("Choose snapshot time")}
        value={toLocalInput(at)}
        onChange={(value) => {
          const next = fromLocalInput(value);
          if (next !== null) dashboardStore.setInstant(next);
        }}
      />
      <span className="text-[11px] text-muted-foreground">{t("snapshot of the minute before")}</span>
    </div>
  );
}

function AbsoluteRangeInputs({
  domain,
  t,
  onApply,
}: {
  domain: Window;
  t: (key: string) => string;
  onApply: () => void;
}) {
  const [from, setFrom] = useState(() => toLocalInput(domain.from));
  const [until, setUntil] = useState(() => toLocalInput(domain.until));

  useEffect(() => {
    setFrom(toLocalInput(domain.from));
  }, [domain.from]);
  useEffect(() => {
    setUntil(toLocalInput(domain.until));
  }, [domain.until]);

  const apply = () => {
    const start = fromLocalInput(from);
    const end = fromLocalInput(until);
    if (start === null || end === null) {
      dashboardStore.setBanner({ tone: "warning", title: t("Pick both ends of the range.") });
      return;
    }
    dashboardStore.setAbsoluteDomain(start, end);
    if (end > start) onApply();
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2" id="abs-range" data-testid="absolute-range">
      <label className="grid min-w-0 gap-1">
        <span className="text-[11px] text-muted-foreground">{t("From")}</span>
        <Input
          type="datetime-local"
          id="abs-from"
          step={1}
          value={from}
          onChange={(event) => setFrom(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") apply();
          }}
          className="h-9 w-full min-w-0 text-xs"
          aria-label={t("Absolute range start")}
        />
      </label>
      <DateReelButton label={t("Choose range start")} value={from} onChange={setFrom} />
      <label className="grid min-w-0 gap-1">
        <span className="text-[11px] text-muted-foreground">{t("To")}</span>
        <Input
          type="datetime-local"
          id="abs-until"
          step={1}
          value={until}
          onChange={(event) => setUntil(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") apply();
          }}
          className="h-9 w-full min-w-0 text-xs"
          aria-label={t("Absolute range end")}
        />
      </label>
      <DateReelButton label={t("Choose range end")} value={until} onChange={setUntil} />
      <Button variant="outline" size="xs" id="abs-apply" onClick={apply}>
        {t("Apply")}
      </Button>
      <Button
        variant="ghost"
        size="xs"
        id="abs-now"
        title={t("Move the end of the range to now")}
        onClick={() => {
          const start = fromLocalInput(from) ?? domain.from;
          dashboardStore.setAbsoluteDomain(start, nowNs());
        }}
      >
        {t("Now")}
      </Button>
    </div>
  );
}

const COLLAPSED_KEY = "lidlesseye.histogram.collapsed";

function storedCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function TimeBar({ header }: { header: HTMLDivElement | null }) {
  const state = useDashboard();
  const t = useT();
  // The histogram is useful for picking a window but expensive in vertical
  // space once the window is set. Collapsing is a local view preference: it
  // stays out of the URL, survives a reload and keeps the brush mounted so its
  // selection and histogram data are still there when it opens again.
  const [collapsed, setCollapsed] = useState(false);
  const [dateEditorOpen, setDateEditorOpen] = useState(false);

  useEffect(() => {
    setCollapsed(storedCollapsed());
  }, []);

  const toggle = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        /* storage is optional */
      }
      return next;
    });
  };

  const domain = resolveDomain(state);
  const win = resolveWindow(state);
  const baseline = resolveBaseline(state);

  const hint =
    state.histEmpty && state.dataRange
      ? `${t("No samples here; data spans")} ${formatClock(state.dataRange.from)} → ${formatClock(
          state.dataRange.until,
        )}`
      : "";

  return (
    <div className="space-y-1.5" data-testid="time-bar">
      {header && createPortal(
      <div className="contents">
        <ToggleGroup
          id="range-mode"
          type="single"
          size="sm"
          className="glass-segment-track relative isolate grid grid-cols-3 rounded-full border p-0.5"
          data-glass-host=""
          value={state.mode}
          onValueChange={(value) => {
            setDateEditorOpen(false);
            if (value === "relative" || value === "absolute") dashboardStore.setMode(value);
            // A snapshot needs a moment, and the only one the switch can name
            // is now; the brush moves it from there.
            if (value === "instant") dashboardStore.setInstant(nowNs());
          }}
          aria-label={t("How the time range is chosen")}
        >
          <TimeIndicator index={["relative", "absolute", "instant"].indexOf(state.mode)} />
          <TimeSegment value="relative" data-mode="relative">
            {t("Relative")}
          </TimeSegment>
          <TimeSegment value="absolute" data-mode="absolute">
            {t("Absolute")}
          </TimeSegment>
          <TimeSegment value="instant" data-mode="instant">
            {t("Point in time")}
          </TimeSegment>
        </ToggleGroup>

        {state.mode === "relative" ? <TimeRangePicker /> : (
          <GlassPopover key={state.mode} open={dateEditorOpen} onOpenChange={setDateEditorOpen} surface="frosted" tempo="quick">
            <GlassPopoverTrigger id="date-range-picker" className="dashboard-headbar-range h-9! w-40 px-3! text-sm!">
              <CalendarDays />
              <span className="min-w-0 truncate">
                {t(state.mode === "absolute" ? "Custom range" : "Point in time")}
              </span>
            </GlassPopoverTrigger>
            <GlassPopoverContent over="edge" align="start" className="w-[22rem] max-w-[calc(100vw-1.5rem)] p-3">
              {state.mode === "absolute"
                ? <AbsoluteRangeInputs domain={domain} t={t} onApply={() => setDateEditorOpen(false)} />
                : <InstantInput domain={domain} t={t} />}
            </GlassPopoverContent>
          </GlassPopover>
        )}

        {/* The map's brush used to answer one question — "when was there
            traffic?" — with one number. The agent records three counters per
            edge, and which one matters depends on the incident: a drop in
            connections, a spike in bytes, or retransmits that explain both. */}
        {state.view === "servicemap" ? (
          <ToggleGroup
            id="map-metric"
            data-testid="map-metric"
            type="single"
            size="sm"
            className="glass-segment-track relative isolate grid grid-cols-3 rounded-full border p-0.5"
            data-glass-host=""
            value={state.mapMetric}
            onValueChange={(value) => {
              if (value) dashboardStore.setMapMetric(value as MapMetric);
            }}
            aria-label={t("What the time chart counts")}
          >
            <TimeIndicator index={MAP_METRICS.findIndex(({ value }) => value === state.mapMetric)} />
            {MAP_METRICS.map((metric) => (
              <TimeSegment
                key={metric.value}
                value={metric.value}
              >
                {t(metric.label)}
              </TimeSegment>
            ))}
          </ToggleGroup>
        ) : null}

        <GlassButton
          size="sm"
          material="tinted"
          id="histogram-toggle"
          data-testid="histogram-toggle"
          aria-expanded={!collapsed}
          aria-controls="time-histogram"
          title={t(collapsed ? "Show the histogram" : "Hide the histogram")}
          onClick={toggle}
          icon={<ChartNoAxesCombined />}
          iconPosition="start"
          className={cn(
            "dashboard-headbar-chart glass-raised h-9!",
            collapsed ? "bg-(--glass-control-fill) text-foreground" : "bg-(--glass-raised-fill) text-foreground",
          )}
        >
          <span className="dashboard-headbar-chart-label inline-flex items-center gap-1.5">
            {t(collapsed ? "Show chart" : "Hide chart")}
            {collapsed ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </span>
        </GlassButton>
      </div>, header)}

      {hint && (
        <div className="flex flex-wrap items-center gap-2 px-2 text-[11px] text-muted-foreground">
          <span>{hint}</span>
          <Button variant="ghost" size="xs" id="range-hint-use" onClick={() => dashboardStore.useDataRange()}>
            {t("Use data range")}
          </Button>
        </div>
      )}

      {/* A zero-height grid row keeps both brushes mounted: the canvas keeps
          its domain, selection and histogram, and the ResizeObserver redraws it
          at the right width when the row opens again. */}
      <div
        id="time-histogram"
        data-testid="time-histogram"
        data-collapsed={collapsed ? "true" : "false"}
        className={cn(
          "grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200",
          collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
      >
        <div inert={collapsed} className="min-h-0 overflow-hidden">
          {state.view === "compare" ? (
            <div className="grid gap-1.5 pt-1">
              {/* One host per brush: a brush paints into its own canvas, so two
                  brushes in one row would fight over the same width. */}
              <Brush
                label={t("A · Baseline")}
                noun={t("samples")}
                domain={domain}
                selection={baseline}
                histogram={state.histData}
                ready={state.ready}
                t={t}
                onCommit={(from, until) => dashboardStore.setBaseline(from, until)}
              />
              <Brush
                label={t("B · Comparison")}
                noun={t("samples")}
                domain={domain}
                selection={win}
                histogram={state.histData}
                ready={state.ready}
                t={t}
                onCommit={(from, until) => dashboardStore.setWindow(from, until)}
              />
            </div>
          ) : (
            <div className="pt-1">
              <Brush
                label={t(
                  state.view === "servicemap"
                    ? (MAP_METRICS.find((metric) => metric.value === state.mapMetric)?.label ??
                        "Connections")
                    : "Time range",
                )}
                noun={t(
                  state.view === "servicemap"
                    ? (MAP_METRICS.find((metric) => metric.value === state.mapMetric)?.noun ??
                        "connections")
                    : "samples",
                )}
                bytes={state.view === "servicemap" && state.mapMetric === "bytes"}
                domain={domain}
                selection={win}
                histogram={state.histData}
                ready={state.ready}
                t={t}
                onCommit={(from, until) => dashboardStore.setWindow(from, until)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TimeIndicator({ index }: { index: number }) {
  return <span
    aria-hidden
    className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc((100%-4px)/3)] rounded-full bg-primary/20 motion-safe:transition-transform motion-safe:duration-200"
    style={{ transform: `translateX(${Math.max(0, index) * 100}%)` }}
  />;
}

function TimeSegment({
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupItem>) {
  return (
    <ToggleGroupItem
      {...props}
      className="relative z-10 h-7 rounded-full px-2.5 text-xs data-[spacing=0]:rounded-full data-[state=on]:bg-transparent data-[state=on]:text-primary"
    >
      <span className="relative z-20">{children}</span>
    </ToggleGroupItem>
  );
}
