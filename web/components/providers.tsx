"use client";

import { useEffect } from "react";

import { GlassToaster } from "@/components/liquid-glass/glass-toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dashboardStore } from "@/lib/store";
import { settingsStore } from "@/lib/settings";
import type { View } from "@/lib/types";

/**
 * The console/debug handle the dashboard has always exposed:
 * `window.lidlesseye.state.mode` in a console, and the same object in the
 * browser smoke test. `state` is a getter so it is always the live snapshot.
 */
function installDebugHandle() {
  const handle = {
    get state() {
      return dashboardStore.getSnapshot();
    },
    reload: () => dashboardStore.reload({ force: true }),
    setView: (view: View) => dashboardStore.setView(view),
    switchTenant: (tenant: string) => dashboardStore.setTenantId(tenant),
    setAbsoluteDomain: (from: number, until: number) =>
      dashboardStore.setAbsoluteDomain(from, until),
    setRelativeRange: (preset: string) => dashboardStore.setRelativeRange(preset),
    setWindow: (from: number, until: number) => dashboardStore.setWindow(from, until),
    setBaseline: (from: number, until: number) => dashboardStore.setBaseline(from, until),
  };
  (window as unknown as { lidlesseye: typeof handle }).lidlesseye = handle;
}

export function Providers({ children }: { children: React.ReactNode }) {
  // Booting in an effect (not during render) keeps the static prerender and
  // the first client render identical: both see the empty initial state, and
  // the first fetch starts after hydration.
  useEffect(() => {
    installDebugHandle();
    dashboardStore.initialize();
    // Apply the saved colour scheme before the first paint of the map: the
    // static HTML ships dark, and this swaps to light (or back) as soon as the
    // client takes over.
    const applyTheme = () => {
      const { theme: mode, glassPalette } = settingsStore.getSnapshot();
      document.documentElement.dataset.glassPalette = glassPalette;
      const dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.classList.toggle("dark", dark);
    };
    applyTheme();
    const unsubscribeSettings = settingsStore.subscribe(applyTheme);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => applyTheme();
    media.addEventListener("change", onScheme);
    return () => {
      unsubscribeSettings();
      media.removeEventListener("change", onScheme);
    };
  }, []);

  return (
    <TooltipProvider delayDuration={300}>
      {children}
      <GlassToaster side="top" align="end" />
    </TooltipProvider>
  );
}
