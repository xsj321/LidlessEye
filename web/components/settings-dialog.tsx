"use client";

// Settings live outside the URL: changing them must not navigate away from the
// screen you are looking at. The dialog is opened from the navigation drawer,
// but it is its own Radix dialog so Escape and focus return behave like any
// other modal surface.

import { useEffect, useState } from "react";
import { Settings2 } from "lucide-react";

import { RangeSlider } from "@/components/liquid-glass/controls/RangeSlider";
import { Checkbox as GlassCheckbox } from "@/components/liquid-glass/controls/Checkbox";
import { GlassSlideToConfirm } from "@/components/liquid-glass/glass-slide-to-confirm";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { GlassAccordion, GlassAccordionItem, GlassAccordionList, GlassAccordionTrigger, GlassAccordionContent } from "@/components/liquid-glass/glass-accordion";
import { Input } from "@/components/ui/input";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogFooter,
  GlassDialogTitle,
  GlassDialogTrigger,
} from "@/components/liquid-glass/glass-dialog";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { Switch as GlassSwitch } from "@/components/liquid-glass/controls/Switch";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { useT } from "@/lib/i18n";
import { RANGES } from "@/lib/time";
import { dashboardStore } from "@/lib/store";
import {
  BUCKET_OPTIONS,
  FLAMEGRAPH_PALETTES,
  GLASS_PALETTES,
  MAX_AUTO_REFRESH_MS,
  MAX_NODES_OPTIONS,
  MIN_AUTO_REFRESH_MS,
  settingsStore,
  THEMES,
  useSettings,
} from "@/lib/settings";
import type { Settings } from "@/lib/settings";
import { VIEWS } from "@/lib/types";

const VIEW_LABELS: Record<string, string> = {
  servicemap: "Service map",
  flamegraph: "Flamegraph",
  compare: "Compare",
  top: "Top functions",
  timeseries: "Time series",
  labels: "Labels",
  sql: "SQL",
  memory: "Memory",
  overview: "Overview",
};

function Row({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-3 py-1.5">
      <div className="min-w-0">
        <Label htmlFor={htmlFor} className="text-xs font-medium">
          {label}
        </Label>
        {hint ? <p className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function NumberSelect({
  label,
  value,
  options,
  format,
  onChange,
}: {
  label: string;
  value: number;
  options: readonly number[];
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <GlassSelect
      label={label}
      value={String(value)}
      options={options.map((option) => ({ value: String(option), label: format(option) }))}
      onValueChange={(next) => { if (next !== null) onChange(Number(next)); }}
      className="w-36! max-w-full [&>:first-child]:sr-only"
    />
  );
}

/**
 * Refresh cadence: preset chips for common values plus a free-form seconds
 * input so an operator can dial in exactly 5s / 10s / 15s / … without a menu.
 */
function RefreshInput({
  value,
  onChange,
  t,
}: {
  value: number;
  onChange: (ms: number) => void;
  t: (key: string) => string;
}) {
  const [text, setText] = useState(String(value / 1000));
  useEffect(() => setText(String(value / 1000)), [value]);

  const commit = () => {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) onChange(seconds * 1000);
    else setText(String(value / 1000));
  };

  return (
    <div className="flex items-center gap-1.5">
      <Input
        id="settings-refresh"
        type="number"
        min={MIN_AUTO_REFRESH_MS / 1000}
        max={MAX_AUTO_REFRESH_MS / 1000}
        step={1}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        className="h-7 w-20 text-xs"
        aria-label={t("Auto-refresh interval")}
      />
      <span className="text-xs text-muted-foreground">s</span>
    </div>
  );
}

export function SettingsDialog({ collapsed = false }: { collapsed?: boolean }) {
  const settings = useSettings();
  const t = useT();

  const update = (patch: Partial<Settings>) => {
    settingsStore.update(patch);
    if (patch.autoRefreshMs !== undefined) dashboardStore.refreshAuto();
  };

  return (
    <GlassDialog>
      <GlassDialogTrigger
        material="tinted"
        size="sm"
        id="settings"
        data-testid="settings-trigger"
        className={`glass-raised w-full bg-(--glass-raised-fill) text-foreground ${collapsed ? "justify-center px-0!" : "justify-start"}`}
        icon={<Settings2 />}
        iconPosition="start"
      >
        <span className={collapsed ? "sr-only" : "truncate"}>{t("Settings")}</span>
      </GlassDialogTrigger>
      <GlassDialogContent data-testid="settings-dialog">
        <GlassDialogTitle>{t("Settings")}</GlassDialogTitle>

        <div className="min-h-0 space-y-1 overflow-y-auto px-1 py-1">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("General")}
          </div>
          <Row label={t("Language")}>
            <GlassSelect
              label={t("Language")}
              value={settings.language}
              options={[{ value: "en", label: t("English") }, { value: "zh", label: t("Chinese") }]}
              onValueChange={(value) => { if (value === "en" || value === "zh") update({ language: value }); }}
              className="w-36! max-w-full [&>:first-child]:sr-only"
            />
          </Row>
          <Row label={t("Theme")}>
            <GlassTabs
              aria-label={t("Theme")}
              size="sm"
              value={settings.theme}
              options={THEMES.map(({ value, label }) => ({ value, label: t(label) }))}
              onValueChange={(theme) => update({ theme })}
              className="bg-card"
              highlightClassName="bg-primary/25"
            />
          </Row>
          <Row label={t("Glass palette")}>
            <GlassSelect
              label={t("Glass palette")}
              value={settings.glassPalette}
              options={GLASS_PALETTES.map(({ value, label }) => ({ value, label: t(label) }))}
              onValueChange={(value) => { if (value) update({ glassPalette: value as Settings["glassPalette"] }); }}
              className="w-36! max-w-full [&>:first-child]:sr-only"
            />
          </Row>

          <div className="mt-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("Start-up")}
          </div>
          <Row label={t("Default view")}>
            <GlassSelect
              label={t("Default view")}
              value={settings.defaultView}
              options={VIEWS.map((value) => ({ value, label: t(VIEW_LABELS[value] ?? value) }))}
              onValueChange={(value) => { if (value) update({ defaultView: value as Settings["defaultView"] }); }}
              className="w-36! max-w-full [&>:first-child]:sr-only"
            />
          </Row>
          <Row label={t("Default range")}>
            <GlassSelect
              label={t("Default range")}
              value={settings.defaultRange}
              options={RANGES.map(([value, label]) => ({ value, label: t(label) }))}
              onValueChange={(value) => { if (value) update({ defaultRange: value }); }}
              className="w-36! max-w-full [&>:first-child]:sr-only"
            />
          </Row>

          <Separator className="my-2" />
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("Refresh")}
          </div>
          <Row label={t("Auto-refresh interval")}>
            <RefreshInput
              value={settings.autoRefreshMs}
              onChange={(value) => update({ autoRefreshMs: value })}
              t={t}
            />
          </Row>

          <Separator className="my-2" />
          <GlassAccordion variant="tiles" tempo="quick" collapsible>
            <GlassAccordionList>
              <GlassAccordionItem value="map">
                <GlassAccordionTrigger>{t("Service map")}</GlassAccordionTrigger>
                <GlassAccordionContent><div className="flex w-full flex-col items-start gap-3">
                  <GlassSwitch
                    size="sm"
                    label={t("Edge labels")}
                    checked={settings.edgeLabels}
                    onChange={(checked) => update({ edgeLabels: checked })}
                  />
                  <GlassCheckbox
                    size="sm"
                    label={t("Expand CronJob pods")}
                    checked={settings.expandCronJobPods}
                    onChange={(checked) => update({ expandCronJobPods: checked })}
                  />
                  <RangeSlider
                    size="sm"
                    label={t("Label zoom threshold")}
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(settings.labelZoom * 100)}
                    onChange={(value) => update({ labelZoom: value / 100 })}
                    startIcon="none"
                    endIcon="none"
                    showValue
                  />
                </div></GlassAccordionContent>
              </GlassAccordionItem>
            </GlassAccordionList>
          </GlassAccordion>

          <Separator className="my-2" />
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("Charts")}
          </div>
          <Row label={t("Flamegraph frame cap")}>
            <NumberSelect
              label={t("Flamegraph frame cap")}
              value={settings.flamegraphMaxNodes}
              options={MAX_NODES_OPTIONS}
              format={(value) => value.toLocaleString("en-US")}
              onChange={(value) => update({ flamegraphMaxNodes: value })}
            />
          </Row>
          <Row label={t("Histogram buckets")}>
            <NumberSelect
              label={t("Histogram buckets")}
              value={settings.histogramBuckets}
              options={BUCKET_OPTIONS}
              format={(value) => String(value)}
              onChange={(value) => update({ histogramBuckets: value })}
            />
          </Row>
          <Row label={t("Flamegraph palette")}>
            <GlassSelect
              label={t("Flamegraph palette")}
              value={settings.flamegraphPalette}
              options={FLAMEGRAPH_PALETTES.map(({ value, label }) => ({ value, label: t(label) }))}
              onValueChange={(value) => {
                if (value) update({ flamegraphPalette: value as Settings["flamegraphPalette"] });
              }}
              className="w-36! max-w-full [&>:first-child]:sr-only"
            />
          </Row>
        </div>

        <GlassDialogFooter className="gap-2">
          <GlassSlideToConfirm
            size="sm"
            hint={false}
            shimmer={false}
            resetAfter={1400}
            successLabel={t("Defaults restored")}
            fillClassName="bg-primary text-primary-foreground"
            onConfirm={() => {
              settingsStore.reset();
              dashboardStore.refreshAuto();
            }}
          >
            {t("Slide to reset settings")}
          </GlassSlideToConfirm>
          <GlassDialogClose variant="solid" className="bg-primary! text-primary-foreground!">{t("Done")}</GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}
