// Browser-side cache for the rendered service map.
//
// Switching to another view and back used to re-query `/api/v1/servicemap`
// even though the tenant and the time window had not moved. The answer lands a
// moment later and the whole drawing is replaced, which reads as a flicker
// (and re-layouts the map under the operator's cursor). The topology only
// depends on the tenant and the chosen window, so a payload is kept in memory
// for the tab and reused until one of those changes; an explicit refresh (the
// Refresh button, `R`, the auto-refresh tick, the toolbar retry) asks the
// server again and replaces the entry.
//
// Memory only, not sessionStorage: a relative window (`1h`) is different on
// every page load, and keeping yesterday's answer under the same key after a
// reload would pass it off as current. A tab's lifetime is the span a reader
// moves between views without re-reading the data.

import type { ServiceMapPayload } from "./types";

/** Identity of a rendered map: tenant plus the chosen window configuration. */
export interface ServiceMapCacheIdentity {
  tenant: string;
  mode: string;
  range: string;
  domainFrom: number;
  domainUntil: number;
  fromNs: number;
  untilNs: number;
}

/** The clock is deliberately absent: a relative window is the same window. */
export function serviceMapCacheKey(identity: ServiceMapCacheIdentity): string {
  return [
    identity.tenant || "default",
    identity.mode,
    identity.range,
    identity.domainFrom,
    identity.domainUntil,
    identity.fromNs,
    identity.untilNs,
  ].join("|");
}

/** Enough for a few windows a reader flips between; the oldest is dropped. */
const MAX_ENTRIES = 4;

const entries = new Map<string, ServiceMapPayload>();

export function getCachedServiceMap(key: string): ServiceMapPayload | null {
  const hit = entries.get(key);
  if (!hit) return null;
  // Refresh the insertion order so the map most recently used is the last
  // one evicted.
  entries.delete(key);
  entries.set(key, hit);
  return hit;
}

export function cacheServiceMap(key: string, payload: ServiceMapPayload): void {
  entries.delete(key);
  entries.set(key, payload);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function clearServiceMapCache(): void {
  entries.clear();
}
