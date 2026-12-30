"use client";


import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { formatClockRange } from "@/lib/format";
import { rangeLabel, resolveWindow } from "@/lib/time";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import { useDashboard } from "@/lib/use-dashboard";

const NO_GROUP = "__none__";

export function Toolbar() {
  const state = useDashboard();
  const { type, profileTypes, groupBy, labelNames, range, mode, filters } = state;
  // A relative range keeps `fromNs`/`untilNs` at zero until the brush moves;
  // the window the query actually ran against is what this line reports.
  const window = resolveWindow(state);
  const t = useT();
  const typeOptions = profileTypes.length ? profileTypes : ["cpu"];
  const groupOptions = ["", "service_name", ...labelNames];
  // A custom relative range (e.g. one shared in a URL) is not one of the
  // presets; without a matching SelectItem Radix renders the control blank.

  // Controls apply the moment they change, so there is no commit step and no
  // "Apply" button: it would only promise something the app never does. The
  // button that looks like one re-runs the query, which is what a user wants
  // when a range is stale or an earlier query failed.
  const scope = groupBy ? `${t("grouped by")} ${groupBy}` : t("every service");
  const filtered = filters.length
    ? `${filters.length} ${filters.length === 1 ? t("filter") : t("filters")}`
    : t("no filters");

  return (
    <div className="px-3 pb-2 pt-3 sm:px-4" data-testid="toolbar">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <GlassSelect
          label={t("Profile type")}
          value={type}
          options={typeOptions.map((name) => ({ value: name, label: name }))}
          onValueChange={(value) => { if (value) dashboardStore.setType(value); }}
          triggerProps={{ id: "profile-type" }}
          className="w-32 max-w-full"
          tempo="quick"
        />
        <GlassSelect
          label={t("Group by")}
          value={groupBy || NO_GROUP}
          options={[...new Set(groupOptions)].map((name) => ({ value: name || NO_GROUP, label: name || t("none") }))}
          onValueChange={(value) => { if (value) dashboardStore.setGroupBy(value === NO_GROUP ? "" : value); }}
          triggerProps={{ id: "group-by" }}
          className="w-60 max-w-full"
          tempo="quick"
        />
      </div>

      {/* The summary answers "what am I looking at" without reading three
          selects: the window the server actually resolved, the grouping, and
          how many label filters are in force. */}
      <p
        className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 font-mono text-[11px] text-muted-foreground"
        data-testid="query-summary"
      >
        <span className="text-foreground/80">{type}</span>
        <span aria-hidden="true">·</span>
        <span>
          {formatClockRange(window.from, window.until)}
          {mode === "relative" ? ` (${t(rangeLabel(range))})` : ""}
        </span>
        <span aria-hidden="true">·</span>
        <span>{scope}</span>
        <span aria-hidden="true">·</span>
        <span>{filtered}</span>
      </p>
    </div>
  );
}
