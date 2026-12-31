"use client";

import { useState } from "react";
import { RefreshCw } from "lucide-react";

import { Banner } from "@/components/banner";
import { FilterBar } from "@/components/filter-bar";
import { NAV, Sidebar } from "@/components/sidebar";
import { TimeBar } from "@/components/time-bar";
import { Switch as GlassSwitch } from "@/components/liquid-glass/controls/Switch";
import { Toolbar } from "@/components/toolbar";
import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabBar } from "@/components/liquid-glass/glass-tab-bar";
import { sweepPage } from "@/components/liquid-glass/glass-sweep";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { QueryProgress } from "@/components/ui/query-progress";
import { FlamegraphView } from "@/components/views/flamegraph-view";
import { LabelsView } from "@/components/views/labels-view";
import { MemoryView } from "@/components/views/memory-view";
import { OverviewView } from "@/components/views/overview-view";
import { DebugView } from "@/components/views/debug-view";
import { ServiceMapView } from "@/components/views/service-map-view";
import { SqlView } from "@/components/views/sql-view";
import { TimeseriesView } from "@/components/views/timeseries-view";
import { TopView } from "@/components/views/top-view";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import type { View } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";

/** The visible name of a view, reusing the drawer's own labels. */
function viewLabel(view: View): string {
  return NAV.find((item) => item.value === view)?.label ?? "Service map";
}

function ViewSwitch({ view, headerControls }: { view: View; headerControls: HTMLDivElement | null }) {
  switch (view) {
    case "flamegraph":
    case "compare":
      return <FlamegraphView />;
    case "top":
      return <TopView />;
    case "timeseries":
      return <TimeseriesView />;
    case "labels":
      return <LabelsView />;
    case "memory":
      return <MemoryView />;
    case "servicemap":
      return <ServiceMapView />;
    case "sql":
      return <SqlView header={headerControls} />;
    case "overview":
      return <OverviewView />;
    case "debug":
      return <DebugView />;
    default:
      return null;
  }
}

export function Dashboard() {
  const state = useDashboard();
  const [headerControls, setHeaderControls] = useState<HTMLDivElement | null>(null);
  const t = useT();

  // The picker always renders. A tenant-scoped token cannot enumerate tenants,
  // and a brand-new server has none on disk yet, so the list is often empty:
  // the control then shows the one tenant that is actually in use — `default`
  // when nothing chose otherwise. Hiding it made an empty install look broken
  // ("there is nothing here, not even a default"), while every query was in
  // fact being answered by `default` all along. The control lives in the
  // header: it changes the whole screen, not just the query row.
  const tenantOptions = state.tenants.length
    ? state.tenants
    : [state.tenant || "default"];

  const showProfileFilters = state.view !== "servicemap" && state.view !== "sql" && state.view !== "memory" && state.view !== "debug";

  const shortcuts = NAV.slice(0, 4).map(({ value, label, icon: Icon }) => ({
    value,
    label: t(value === "servicemap" ? "Map" : label),
    icon: <Icon />,
  }));

  return (
    <div id="app-shell">
      <div className="ambient-flow" aria-hidden="true" />
      {/* Keyboard users land here first: the drawer holds seven buttons before
          the content starts, and tabbing through them on every view switch is
          the tax this link refunds. It is off-screen until focused. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-xs focus:shadow-lg focus:ring-2 focus:ring-ring"
      >
        {t("Skip to main content")}
      </a>
      <Sidebar />

      <div id="app-content" className="flex min-w-0 flex-1 flex-col">
        <div className="shrink-0">
          <header className="grid gap-2 pb-3 pt-1">
            <h1 className="px-2 text-[1.75rem] font-semibold leading-tight tracking-[-0.045em] sm:px-4">{t(viewLabel(state.view))}</h1>
            <div className="glass-surface glass-island dashboard-headbar min-w-0 border">
              <div className="dashboard-headbar-controls flex items-center gap-2 overflow-x-auto whitespace-nowrap px-2.5 py-1.5">
                <div ref={setHeaderControls} className="contents" />
                {state.view !== "sql" && (
                  <>
                    {state.view !== "debug" && <div className="dashboard-headbar-auto shrink-0" title={t("Auto refresh")}>
                      <GlassSwitch
                        size="sm"
                        label={t("Auto refresh")}
                        labelSide="left"
                        checked={state.auto}
                        onChange={(checked) => dashboardStore.setAuto(checked)}
                      />
                    </div>}
                    <GlassButton
                      material="tinted"
                      size="sm"
                      className="size-9! px-0! text-foreground"
                      aria-label={t("Refresh")}
                      title={t("Refresh")}
                      icon={<RefreshCw className={state.loading ? "motion-safe:animate-spin" : undefined} />}
                      onClick={() => {
                        void dashboardStore.reload({ force: true });
                        void dashboardStore.loadHistogram();
                      }}
                    />
                  </>
                )}
                <GlassSelect
                  label={t("Tenant")}
                  value={state.tenant}
                  options={tenantOptions.map((id) => ({ value: id, label: id }))}
                  onValueChange={(id) => { if (id) dashboardStore.setTenantId(id); }}
                  className="dashboard-headbar-tenant ml-auto w-36 shrink-0 [&>:first-child]:sr-only"
                  tempo="quick"
                />
                <span className="shrink-0 font-mono text-xs text-muted-foreground" data-testid="build-info">
                  {state.build}
                </span>
              </div>
            </div>
          </header>

          {showProfileFilters && (
            <div className="glass-surface glass-filter-shelf border">
              <Toolbar />
              <FilterBar />
            </div>
          )}
          {state.view !== "sql" && state.view !== "debug" && <TimeBar header={headerControls} />}
        </div>
        <Banner />

        <main
          id="main"
          // The skip link points here, so the target has to be focusable; -1
          // keeps it out of the tab order while still letting focus land.
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-auto rounded-2xl px-1 py-3 outline-none"
          data-loading={state.loading ? "1" : undefined}
        >
          {state.ready ? (
            <ViewSwitch view={state.view} headerControls={headerControls} />
          ) : (
            <QueryProgress height={420} />
          )}
        </main>
        <div className="flex shrink-0 justify-center pb-1 sm:hidden">
          <GlassTabBar
            aria-label={t("Dashboard views")}
            items={shortcuts}
            value={state.view}
            lens="liquid"
            onValueChange={(view) => {
              if (view === state.view) return;
              const change = () => dashboardStore.setView(view);
              if (!sweepPage({
                at: { x: window.innerWidth / 2, y: window.innerHeight - 24 },
                from: "bottom",
                work: Promise.resolve(),
                tune: { gather: 0 },
                change,
              })) change();
            }}
          />
        </div>
      </div>
    </div>
  );
}
