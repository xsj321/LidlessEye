"use client"

import * as React from "react"
import { Progress as ProgressPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * A determinate bar.
 *
 * The dashboard uses this where the work has a countable size — peers still to
 * fetch, buckets still to read — so the bar can actually say how far along it
 * is. `value` is 0–100; `null` renders the indeterminate state for work whose
 * total is unknown.
 */
function Progress({
  className,
  value,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root>) {
  // Radix only emits `data-state` when it owns the state machine; an explicit
  // `value` of null/undefined means "no total yet", and that is what has to
  // reach the indicator's indeterminate styling.
  const determinate = typeof value === "number" && Number.isFinite(value)
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      data-state={determinate ? "determinate" : "indeterminate"}
      value={determinate ? value : null}
      className={cn(
        "relative h-1.5 w-full overflow-hidden rounded-full bg-accent",
        className
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn(
          "h-full w-full flex-1 bg-primary",
          determinate
            ? "transition-transform duration-200 ease-out"
            : // No total yet: sweep the strip instead of pretending to be 0 %.
              "motion-safe:animate-pulse"
        )}
        style={
          determinate
            ? { transform: `translateX(-${100 - (value as number)}%)` }
            : undefined
        }
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
