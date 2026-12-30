"use client";

import { useEffect, useState } from "react";
import { ChevronsUpDown, Plus, X } from "lucide-react";

import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassMenu, GlassMenuTrigger, GlassMenuContent, GlassMenuRadioGroup, GlassMenuRadioItem } from "@/components/liquid-glass/glass-menu";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n";
import { composeSelector, OPS } from "@/lib/selector";
import { dashboardStore } from "@/lib/store";
import type { LabelFilter } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";
import { cn } from "@/lib/utils";

/**
 * Label value picker. The list comes from the server scoped by the other
 * filters, so it is loaded per row and per label — a plain Select would have
 * to render thousands of options with no way to search them.
 */
function ValueCombobox({
  label,
  value,
  onChange,
}: {
  label: string | undefined;
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const state = useDashboard();
  // The value list is scoped by the other active filters, the tenant and the
  // selected domain. Depending on `label` alone kept stale options after any
  // of those changed (and after the user switched labels).
  const scopeKey = [
    state.tenant,
    state.mode,
    state.range,
    state.domainFrom,
    state.domainUntil,
    state.refreshTick,
    state.filters
      .filter((filter) => filter.label !== label && !filter.raw)
      .map((filter) => `${filter.label}${filter.op}${filter.value}`)
      .join("\u0001"),
  ].join("\u0002");

  useEffect(() => {
    setOptions([]);
    setNote("");
    if (!label) return;
    let cancelled = false;
    void dashboardStore.filterValues(label).then((result) => {
      if (cancelled) return;
      setOptions(result.values);
      setNote(result.note);
    });
    return () => {
      cancelled = true;
    };
  }, [label, scopeKey]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          role="combobox"
          data-role="value"
          aria-expanded={open}
          disabled={!label}
          title={note || "Label value"}
          className="w-40 max-w-full justify-between rounded-full font-normal"
        >
          <span className={cn("truncate", !value && "text-muted-foreground")}>
            {value || "value…"}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-0" align="start">
        <Command>
          <CommandInput placeholder="Search values…" />
          <CommandList>
            <CommandEmpty>No values found.</CommandEmpty>
            <CommandGroup>
              {options.map((option) => (
                <CommandItem
                  key={option}
                  value={option}
                  data-checked={option === value}
                  onSelect={() => {
                    onChange(option);
                    setOpen(false);
                  }}
                >
                  <span className="truncate font-mono text-xs">{option}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
        {note ? <p className="border-t px-2 py-1.5 text-[11px] text-muted-foreground">{note}</p> : null}
      </PopoverContent>
    </Popover>
  );
}

/** One matcher row: label, operator, value. */
function FilterRow({ filter, index }: { filter: LabelFilter; index: number }) {
  const { filters, labelNames } = useDashboard();
  const names = filter.label && !labelNames.includes(filter.label)
    ? [filter.label, ...labelNames]
    : labelNames;

  const update = (patch: Partial<LabelFilter>) => {
    const next = filters.map((row, i) => {
      if (i !== index) return row;
      // Changing the label makes the previous value meaningless; clear it
      // rather than applying A's value to B.
      const clearValue = patch.label !== undefined && patch.label !== row.label;
      return { ...row, ...(clearValue ? { value: "" } : {}), ...patch };
    });
    dashboardStore.setFilters(next);
  };

  const remove = () => {
    dashboardStore.setFilters(filters.filter((_, i) => i !== index));
  };

  if (filter.raw !== undefined) {
    // Pasted matcher: show it, let it apply, but do not pretend it is editable
    // with dropdowns it cannot round-trip through.
    return (
      <span className="glass-filter-chip filter-row inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-dashed py-1 pl-3 pr-1">
        <span
          className="filter-raw truncate font-mono text-xs text-muted-foreground"
          title="Selector expression kept as written"
        >
          {filter.raw}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          data-role="remove"
          onClick={remove}
          title="Remove this filter"
          aria-label="Remove this filter"
        >
          <X />
        </Button>
      </span>
    );
  }

  return (
    <span className="glass-filter-chip filter-row flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-2xl border p-1 sm:inline-flex sm:rounded-full">
      <Select
        value={filter.label ?? ""}
        onValueChange={(value) => update({ label: value, value: "" })}
      >
        <SelectTrigger
          size="sm"
          data-role="label"
          className="w-36 max-w-full rounded-full"
          aria-label="Label name"
        >
          <SelectValue placeholder="label" />
        </SelectTrigger>
        <SelectContent>
          {names.length ? (
            names.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))
          ) : (
            <SelectItem value="service_name">service_name</SelectItem>
          )}
        </SelectContent>
      </Select>

      <GlassMenu>
        <GlassMenuTrigger data-role="op" aria-label="Operator" className="h-8! rounded-full px-3! text-xs! text-foreground">
          {OPS.find(([value]) => value === (filter.op ?? "="))?.[1] ?? filter.op}
        </GlassMenuTrigger>
        <GlassMenuContent>
          <GlassMenuRadioGroup value={filter.op ?? "="} onValueChange={(op) => update({ op })}>
            {OPS.map(([value, label]) => (
              <GlassMenuRadioItem key={value} value={value}>{label}</GlassMenuRadioItem>
            ))}
          </GlassMenuRadioGroup>
        </GlassMenuContent>
      </GlassMenu>

      <ValueCombobox
        label={filter.label}
        value={filter.value}
        onChange={(value) => update({ value })}
      />

      <Button
        variant="ghost"
        size="icon-xs"
        data-role="remove"
        onClick={remove}
        title="Remove this filter"
        aria-label="Remove this filter"
      >
        <X />
      </Button>
    </span>
  );
}

export function FilterBar() {
  const { filters, labelNames } = useDashboard();
  const t = useT();
  const selector = composeSelector(filters);

  const addFilter = () => {
    const used = new Set(filters.map((filter) => filter.label));
    const name = labelNames.find((candidate) => !used.has(candidate)) ?? labelNames[0] ?? "service_name";
    dashboardStore.setFilters([...filters, { label: name, op: "=", value: "" }]);
  };

  return (
    <div
      className="min-w-0 space-y-2 border-t border-border/70 px-3 py-2 sm:px-4"
      id="filters"
      data-testid="filter-bar"
      data-selector={selector}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t("Filters")}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <GlassButton
              material="tinted"
              size="sm"
              icon={<Plus />}
              iconPosition="start"
              className="filter-add bg-primary/15 text-primary"
              onClick={addFilter}
            >
              {t("Add filter")}
            </GlassButton>
          </TooltipTrigger>
          <TooltipContent>Add a label matcher to the selector</TooltipContent>
        </Tooltip>
        {selector ? (
          <code
            className="min-w-0 max-w-full truncate font-mono text-xs text-muted-foreground sm:ml-auto"
            title={selector}
            data-testid="selector-preview"
          >
            {selector}
          </code>
        ) : null}
      </div>

      {filters.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {filters.map((filter, index) => (
            <FilterRow key={`${index}-${filter.label ?? filter.raw ?? ""}`} filter={filter} index={index} />
          ))}
        </div>
      )}

    </div>
  );
}
