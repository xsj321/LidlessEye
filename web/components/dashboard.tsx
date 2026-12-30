"use client";

import { RefreshCw } from "lucide-react";

import { Banner } from "@/components/banner";
import { FilterBar } from "@/components/filter-bar";
import { NAV, Sidebar } from "@/components/sidebar";
import { TimeBar } from "@/components/time-bar";
import { Toolbar } from "@/components/toolbar";
import { GlassActionButton } from "@/components/liquid-glass/glass-action-button";
import { GlassTabBar } from "@/components/liquid-glass/glass-tab-bar";
import { sweepPage } from "@/components/liquid-glass/glass-sweep";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { QueryProgress } from "@/components/ui/query-progress";
import { FlamegraphView } from "@/components/views/flamegraph-view";
import { LabelsView } from "@/components/views/labels-view";
import { MemoryView } from "@/components/views/memory-view";
import { OverviewView } from "@/components/views/overview-view";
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

function ViewSwitch({ view }: { view: View }) {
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
      return <SqlView />;
    case "overview":
      return <OverviewView />;
    default:
      return null;
  }
}

export function Dashboard() {
  const state = useDashboard();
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

  const shortcuts = NAV.slice(0, 4).map(({ value, label, icon: Icon }) => ({
    value,
    label: t(value === "servicemap" ? "Map" : label),
    icon: <Icon />,
  }));

  return (
    <div id="app-shell">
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
          <header className="flex min-h-16 flex-wrap items-center justify-between gap-2 px-2 pb-3 pt-1 sm:px-4">
            <h1 className="text-[1.75rem] font-semibold leading-tight tracking-[-0.045em]">{t(viewLabel(state.view))}</h1>
            <div className="glass-surface glass-island flex min-w-0 flex-wrap items-center gap-2 border px-2.5 py-1.5">
              {state.view === "servicemap" ? <Toolbar /> : null}
              <GlassSelect
                label={t("Tenant")}
                value={state.tenant}
                options={tenantOptions.map((id) => ({ value: id, label: id }))}
                onValueChange={(id) => { if (id) dashboardStore.setTenantId(id); }}
                className="w-28 max-w-full sm:w-36 [&>:first-child]:sr-only"
                tempo="quick"
              />
              <span className="hidden font-mono text-xs text-muted-foreground lg:inline" data-testid="build-info">
                {state.build}
              </span>
              <GlassActionButton
                material="tinted"
                size="sm"
                className="bg-primary text-primary-foreground"
                icon={<RefreshCw />}
                pendingLabel={t("Refreshing…")}
                successLabel={t("Refreshed")}
                resetAfter={1100}
                onAction={() => Promise.all([
                  dashboardStore.reload({ force: true }),
                  dashboardStore.loadHistogram(),
                ])}
              >
                {t("Refresh")}
              </GlassActionButton>
            </div>
          </header>

          {/* The Memory and SQL pages have their own toolbars and time controls,
              and the service map draws its own legend. Rendering the global
              filter strip there crowded out the content for no use. */}
          {state.view !== "memory" && state.view !== "sql" ? (
            <div className="space-y-2">
              {state.view !== "servicemap" ? (
                <div className="glass-surface glass-filter-shelf border">
                  <Toolbar />
                  <FilterBar />
                </div>
              ) : null}
              <TimeBar />
            </div>
          ) : null}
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
            <ViewSwitch view={state.view} />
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
