"use client";

import { useEffect, useState } from "react";
import { Tags, ListFilter } from "lucide-react";

import { Button } from "@/components/ui/button";
import { GlassSearch } from "@/components/liquid-glass/glass-search";
import { ScrollArea } from "@/components/ui/scroll-area";
import { QueryProgress } from "@/components/ui/query-progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatCount } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { dashboardStore } from "@/lib/store";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

/**
 * Tag explorer: the label names on the left, the values of the selected label
 * on the right. Clicking a value narrows the selector, which is how you go from
 * "something is slow" to "it is slow on this pod".
 */
export function LabelsView() {
  const { explorerNames, activeLabel, explorerValues, loading } = useDashboard();
  const t = useT();
  const [search, setSearch] = useState("");

  // The search box filters the values of one label; carrying it over to the
  // next label hides that label's values behind a query the operator typed for
  // a different label.
  useEffect(() => {
    setSearch("");
  }, [activeLabel]);

  const needle = search.trim().toLowerCase();
  const filtered = needle
    ? explorerValues.filter((row) => row.value.toLowerCase().includes(needle))
    : explorerValues;
  const max = filtered.reduce((acc, row) => Math.max(acc, row.total ?? 0), 0) || 1;

  if (!explorerNames.length && loading) {
    return <QueryProgress height={420} />;
  }

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="glass-surface glass-feature-toolbar flex flex-wrap items-center gap-2 border px-3 py-2">
        <GlassSearch
          label={t("Filter label values")}
          placeholder={t("Filter values…")}
          onQueryChange={setSearch}
          layers={[
            {
              value: "names",
              label: t("Labels"),
              icon: <Tags />,
              items: explorerNames.map((name) => ({ value: name, label: name })),
            },
            {
              value: "values",
              label: t("Values"),
              icon: <ListFilter />,
              items: explorerValues.map((row) => ({ value: row.value, label: row.value })),
            },
          ]}
          onAction={(item, layer) => {
            if (layer.value === "names") return dashboardStore.selectLabel(item.value);
            if (activeLabel) dashboardStore.filterByLabel(activeLabel, item.value);
          }}
          className="glass-search-control w-full max-w-80 text-foreground sm:w-80!"
          material="tinted"
          tempo="quick"
        />
        <span className="text-[11px] text-muted-foreground" data-testid="label-count">
          {activeLabel
            ? `${filtered.length} ${t(filtered.length === 1 ? "value" : "values")} ${t("for")} ${activeLabel}`
            : ""}
        </span>
        <span className="flex-1" />
        <span className="text-[11px] text-faint">{t("Click a value to add it to the selector.")}</span>
      </div>

      <div className="grid min-h-0 gap-2 md:grid-cols-[220px_1fr]">
        <ScrollArea className="glass-list label-names h-[420px] rounded-2xl border">
          <div className="flex flex-col p-1">
            {explorerNames.map((name) => (
              <button
                key={name}
                type="button"
                data-name={name}
                aria-pressed={name === activeLabel}
                data-state={name === activeLabel ? "selected" : undefined}
                onClick={() => void dashboardStore.selectLabel(name)}
                className={cn(
                  "glass-list-row truncate rounded-lg px-3 py-1.5 text-left font-mono text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  name === activeLabel ? "font-medium text-primary" : "text-muted-foreground",
                )}
              >
                {name}
              </button>
            ))}
            {!explorerNames.length ? (
              <p className="p-2 text-[11px] text-muted-foreground">{t("No labels in this window.")}</p>
            ) : null}
          </div>
        </ScrollArea>

        <div className="label-values">
          <Table className="label-table">
            <TableHeader>
              <TableRow>
                <TableHead>{t("Value")}</TableHead>
                <TableHead className="w-[30%]" />
                <TableHead className="text-right">{t("Total")}</TableHead>
                <TableHead className="w-20" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((row) => (
                <TableRow key={row.value}>
                  <TableCell className="max-w-0">
                    <div className="truncate font-mono text-xs" title={row.value}>
                      {row.value}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="h-2 w-full overflow-hidden rounded-sm bg-secondary">
                      <div
                        className="h-full rounded-sm bg-primary/70"
                        style={{
                          width: `${Math.max(1, Math.round(((row.total ?? 0) / max) * 100))}%`,
                        }}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs">
                    {formatCount(row.total ?? 0)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="xs"
                      data-value={row.value}
                      onClick={() => {
                        if (!activeLabel) return;
                        dashboardStore.filterByLabel(activeLabel, row.value);
                      }}
                    >
                      {t("Filter")}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!filtered.length ? (
                <TableRow>
                  <TableCell colSpan={4} className="h-24 text-center text-xs text-muted-foreground">
                    {activeLabel ? t("No values.") : t("No labels in this window")}
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  );
}
