"use client";

// Navigation drawer for the whole application.
//
// These buttons switch the *page*, not a panel: each one is addressable in the
// hash and adds a history entry, so the landmark is a `<nav>` with
// `aria-current="page"`. Keeping `data-view`/`data-state` on the buttons is
// deliberate — the browser smoke test clicks them by name and checks which one
// is lit, exactly as a user would.
//
// Collapsing keeps the same buttons in the DOM with their labels visually
// hidden. Nothing is unmounted: a keyboard user can Tab through the icons and a
// tooltip names each one, while the content pane gains the full width.

import { ExternalLink } from "lucide-react";
import { GlassLayer } from "@/components/liquid-glass/glass-layer";
import { useEffect, useState } from "react";
import {
  Activity,
  Bug,
  Database,
  Flame,
  GitCompare,
  LayoutDashboard,
  ListOrdered,
  MemoryStick,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Tags,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { SettingsDialog } from "@/components/settings-dialog";
import { GlassButton } from "@/components/liquid-glass/glass-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import type { View } from "@/lib/types";
import { cn } from "@/lib/utils";

import { useDashboard } from "@/lib/use-dashboard";

export interface NavItem {
  value: View;
  label: string;
  icon: LucideIcon;
}

export const NAV: ReadonlyArray<NavItem> = [
  { value: "servicemap", label: "Service map", icon: Network },
  { value: "sql", label: "SQL", icon: Database },
  { value: "overview", label: "Overview", icon: LayoutDashboard },
  { value: "flamegraph", label: "Flamegraph", icon: Flame },
  { value: "compare", label: "Compare", icon: GitCompare },
  { value: "top", label: "Top functions", icon: ListOrdered },
  { value: "timeseries", label: "Time series", icon: Activity },
  { value: "memory", label: "Memory", icon: MemoryStick },
  { value: "labels", label: "Labels", icon: Tags },
  { value: "debug", label: "Debug", icon: Bug },
];

const COLLAPSED_KEY = "lidlesseye.sidebar.collapsed";

function storedCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function CollapseButton({
  collapsed,
  toggle,
  t,
}: {
  collapsed: boolean;
  toggle: () => void;
  t: (key: string) => string;
}) {
  const label = collapsed ? t("Expand navigation") : t("Collapse navigation");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <GlassButton
          id="sidebar-toggle"
          data-testid="sidebar-toggle"
          material="tinted"
          size="sm"
          className="glass-raised w-8 shrink-0 bg-(--glass-raised-fill) px-0! text-foreground"
          icon={collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          pull={false}
          aria-label={label}
          aria-expanded={!collapsed}
          aria-controls="tabs"
          onClick={toggle}
        />
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function Brand({
  collapsed,
  toggle,
  t,
}: {
  collapsed: boolean;
  toggle: () => void;
  t: (key: string) => string;
}) {
  return (
    <div
      className={cn(
        "flex h-12 shrink-0 items-center gap-2 border-b px-3",
        collapsed && "justify-center px-2",
      )}
    >
      <svg className="size-5 shrink-0 text-primary" viewBox="0 0 32 32" aria-hidden="true">
        <path
          d="M4 16c3.4-7 7.6-7 12 0s8.6 7 12 0"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.6}
          strokeLinecap="round"
        />
        <circle cx="16" cy="16" r="3.4" fill="currentColor" />
      </svg>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm font-medium tracking-tight",
          collapsed && "sr-only",
        )}
      >
        LidlessEye
      </span>
      {/* Expanded: the button is a flex item beside the wordmark, never an
          absolute overlay on top of it. Collapsed: it is hidden here and
          rendered as the last option of the icon nav below. */}
      {collapsed ? null : <CollapseButton collapsed={false} toggle={toggle} t={t} />}
    </div>
  );
}

export function Sidebar() {
  const state = useDashboard();
  const t = useT();
  const [collapsed, setCollapsed] = useState(false);

  // Read the preference after hydration so the prerendered HTML and the first
  // client render agree; the drawer then settles into the saved width.
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 700px)");
    const sync = () => setCollapsed(narrow.matches || storedCollapsed());
    sync();
    narrow.addEventListener("change", sync);
    return () => narrow.removeEventListener("change", sync);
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

  return (
    <aside
      id="sidebar"
      data-testid="sidebar"
      data-collapsed={collapsed ? "true" : "false"}
      aria-label={t("Application navigation")}
      className={cn(
        "glass-surface glass-navigation flex h-full shrink-0 flex-col border",
        "motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-out",
        collapsed ? "w-12" : "w-52",
      )}
    >
      <Brand collapsed={collapsed} toggle={toggle} t={t} />

      <nav id="tabs" aria-label={t("Dashboard views")} className="min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto p-2 sidebar-navigation">
        {NAV.map(({ value, label, icon: Icon }) => {
          const active = state.view === value;
          const text = t(label);
          return (
            <Tooltip key={value}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-glass-host={active ? "" : undefined}
                  data-view={value}
                  data-state={active ? "active" : "inactive"}
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? text : undefined}
                  onClick={() => dashboardStore.setView(value)}
                  className={cn(
                    "relative flex h-9 w-full items-center gap-2.5 rounded-full px-3 text-sm outline-none transition-colors",
                    "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70",
                    active
                      ? "glass-raised bg-(--glass-raised-fill) text-foreground"
                      : "glass-hoverable text-muted-foreground",
                    collapsed && "justify-center px-0",
                  )}
                >
                  {active && <GlassLayer material="tinted" surface="liquid" />}
                  <Icon className="size-4 shrink-0" />
                  <span className={cn("truncate", collapsed && "sr-only")}>{text}</span>
                </button>
              </TooltipTrigger>
              {collapsed ? <TooltipContent side="right">{text}</TooltipContent> : null}
            </Tooltip>
          );
        })}
        {/* The expand control is the last option of the collapsed rail, so it
            never sits on top of the brand and stays easy to find by touch. */}
        {collapsed ? (
          <div className="pt-1">
            <CollapseButton collapsed toggle={toggle} t={t} />
          </div>
        ) : null}
      </nav>

      <div className="border-t p-2">
        <SettingsDialog collapsed={collapsed} />
        <a
          href="https://github.com/xsj321/LidlessEye"
          target="_blank"
          rel="noreferrer"
          aria-label="GitHub · LidlessEye"
          title="GitHub · LidlessEye"
          className={cn("glass-hoverable mt-1 flex h-9 items-center gap-2 rounded-full px-3 text-sm text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring", collapsed && "justify-center px-0")}
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-4 shrink-0"><path d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.76-.24.76-.54l-.01-2.09c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.64-1.25-1.64-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.22 3.27.93.1-.73.39-1.22.71-1.5-2.5-.28-5.12-1.25-5.12-5.56 0-1.22.43-2.23 1.15-3.01-.12-.28-.5-1.42.11-2.96 0 0 .95-.3 3.09 1.15a10.74 10.74 0 0 1 5.62 0c2.14-1.45 3.08-1.15 3.08-1.15.61 1.54.23 2.68.11 2.96.72.78 1.15 1.79 1.15 3.01 0 4.32-2.63 5.27-5.14 5.55.4.35.77 1.03.77 2.08l-.01 3.08c0 .3.2.65.77.54A11.25 11.25 0 0 0 12 .75Z" /></svg>
          {!collapsed && <><span className="flex-1">GitHub</span><ExternalLink className="size-3" /></>}
        </a>
      </div>
    </aside>
  );
}
