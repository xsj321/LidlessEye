"use client";

// Data behind the node panel.
//
// A node drawer can show network history, heap/CPU profiles, DNS or SQL, and
// those are independent questions. Loading all of them when the drawer opens
// made the default tab wait for a profile flamegraph it never displays. Each
// resource is therefore fetched only when the active tab needs it, and each
// tab has its own settled state and progress.

import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";
import { composeSelector } from "@/lib/selector";
import { useSettings } from "@/lib/settings";
import { useDashboard } from "@/lib/use-dashboard";
import { profileFilters } from "@/lib/servicemap-graph";
import { iso } from "@/lib/time";
import type {
  FlamegraphPayload,
  LabelFilter,
  MapHistoryPayload,
  ServiceInstance,
  ServiceMapNode,
  TimeseriesPayload,
  TopPayload,
} from "@/lib/types";

export type NodeTab =
  | "slo"
  | "instances"
  | "cpu"
  | "memory"
  | "net"
  | "dns"
  | "profiling"
  | "sql";

export interface ProfileUnit {
  name: string;
  unit: string;
  totalValue?: number;
  batchCount?: number;
  virtual?: boolean;
}

export interface NodeData {
  history: MapHistoryPayload | null;
  /** The same window restricted to `protocol=dns`, for the DNS tab. */
  dnsHistory: MapHistoryPayload | null;
  /** Pods behind the node; read with the history, not with the map. */
  instances: ServiceInstance[];
  /** Container names behind the node, for the per-container rows. */
  containers: string[];
  /** Profile type behind `profile`, `top` and `flamegraph`. */
  profileType: string | null;
  /** All types with data behind this node in the selected window. */
  units: ProfileUnit[];
  profile: TimeseriesPayload | null;
  top: TopPayload | null;
  flamegraph: FlamegraphPayload | null;
  loading: boolean;
  profileLoading: boolean;
  /** The hottest-functions ranking is still being fetched (Profiling tab). */
  topLoading: boolean;
  /** The history/DNS/types answer has landed (or failed). */
  baseSettled: boolean;
  /** The profile for the selected type has landed (or failed, or none asked). */
  profileSettled: boolean;
  /**
   * Every payload the active tab reads has arrived. Kept as `ready` for older
   * callers; new code should gate each tab on `tabSettled` instead so a slow
   * flamegraph does not hold the other seven tabs behind a spinner.
   */
  ready: boolean;
  tabSettled: boolean;
  /** 0–100 for the bar that stands in for the drawings while they wait. */
  progress: number;
  error: string | null;
  setProfileType: (name: string) => void;
}

interface ProfileData {
  profile: TimeseriesPayload | null;
  top: TopPayload | null;
  flamegraph: FlamegraphPayload | null;
}

/** Types whose values are nanoseconds of wall-clock time. */
export const CPU_TYPES = ["cpu", "off_cpu", "wall"] as const;

/** Heap types the agent can produce, in the order an operator reads them. */
export const MEMORY_TYPES = [
  "inuse_space",
  "alloc_space",
  "inuse_objects",
  "alloc_objects",
] as const;

const MEMORY_HINT = /mem|rss|heap|alloc|object|resident/i;

export function isCpuType(name: string | null | undefined): boolean {
  return Boolean(name && (CPU_TYPES as readonly string[]).includes(name));
}

export function isMemoryType(unit: ProfileUnit): boolean {
  return (
    (MEMORY_TYPES as readonly string[]).includes(unit.name) ||
    unit.unit === "bytes" ||
    unit.unit === "count" ||
    MEMORY_HINT.test(unit.name)
  );
}

/**
 * Which heap type to show first. "What is this service holding?" is the
 * question a node panel is asked, so in-use bytes wins over an allocation
 * rate, and bytes win over object counts because the axis is formatted that
 * way. The dropdown still offers every type present.
 */
export function pickMemoryType(units: ProfileUnit[]): string | null {
  for (const name of MEMORY_TYPES) {
    if (units.some((unit) => unit.name === name)) return name;
  }
  return units.find(isMemoryType)?.name ?? null;
}

/** CPU is the default question; a heap-only workload still gets a usable tab. */
function defaultProfileType(units: ProfileUnit[]): string | null {
  for (const name of CPU_TYPES) {
    if (units.some((unit) => unit.name === name)) return name;
  }
  return units[0]?.name ?? null;
}

/**
 * The types the selector should offer.
 *
 * A service node is joined to profiles by `service_name`, so profiling a
 * cluster service normally shows no rows: the requests were served by a
 * workload whose label is different. That used to leave the selector at
 * "none", disabled, and the tab unable to ask the one question it can always
 * answer — CPU. Offer the CPU types whenever a selector exists, so the tab
 * opens on `cpu` instead of an empty dropdown.
 */
function unitsFor(units: ProfileUnit[], selector: string): ProfileUnit[] {
  if (units.length) return units;
  return selector ? CPU_TYPES.map((name) => ({ name, unit: "nanoseconds" })) : [];
}

const BUCKETS = 72;
const MAX_ENTRIES = 24;

const historyCache = new Map<string, MapHistoryPayload>();
const dnsCache = new Map<string, MapHistoryPayload | null>();
const typesCache = new Map<string, ProfileUnit[]>();
const profileCache = new Map<string, ProfileData>();
/**
 * Flamegraphs are the one expensive query in the panel, and the relative
 * window moves with every auto-refresh tick. Caching the last answer for a
 * minute means a 30 s refresh no longer recomputes (and re-layouts) the same
 * graph; the window only advances the data by one bucket anyway.
 */
const FLAMEGRAPH_TTL_MS = 60_000;
const flameCache = new Map<string, { at: number; payload: FlamegraphPayload | null }>();

/**
 * Exclusive time comes straight from the flamegraph tree: a node's value is
 * the whole subtree, so subtracting its direct children leaves what the
 * function itself spent. Asking `/top` for this rank meant a second heavy
 * scan running beside the flamegraph query, which made the Profiling tab
 * slower than opening the flamegraph page directly.
 */
function topFromFlamegraph(payload: FlamegraphPayload | null): TopPayload | null {
  if (!payload || !payload.total || !payload.names?.length) return null;
  const values = payload.values ?? [];
  const childSum = new Array<number>(payload.names.length).fill(0);
  payload.levels.forEach((parent, index) => {
    if (parent >= 0 && parent < childSum.length) {
      childSum[parent] += values[index] ?? 0;
    }
  });
  const byName = new Map<string, number>();
  payload.names.forEach((name, index) => {
    if (payload.levels[index] < 0) return;
    const self = (values[index] ?? 0) - childSum[index];
    if (self > 0 && name) byName.set(name, (byName.get(name) ?? 0) + self);
  });
  const items = [...byName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, self_value]) => ({ name, self_value, total_value: self_value }));
  return items.length ? { items, unit: payload.unit, total_value: payload.total } : null;
}

function cachePut<T>(cache: Map<string, T>, key: string, value: T) {
  // Map iteration order doubles as LRU order: an updated entry moves to the
  // back, and only a genuinely new entry can push the oldest one out.
  if (cache.has(key)) {
    cache.delete(key);
    cache.set(key, value);
    return;
  }
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function selectorsFor(node: ServiceMapNode): LabelFilter[] {
  return profileFilters(node) ?? [];
}

/** The labels a node's profiles carry, as a selector string. */
export function selectorOf(node: ServiceMapNode): string {
  return composeSelector(selectorsFor(node));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useNodeData(
  node: ServiceMapNode | null,
  window: { from: number; until: number },
  tab: NodeTab = "slo",
): NodeData {
  const dashboard = useDashboard();
  const tenant = dashboard.tenant;
  const selector = node ? selectorOf(node) : "";
  const nodeId = node?.id ?? "";
  const flamegraphMaxNodes = useSettings().flamegraphMaxNodes;
  // Every dimension the requests or the cached payload depend on belongs in
  // the key: two tenants can share a node id, and a different max_nodes limit
  // produces a different flamegraph for the same service.
  const key = node
    ? `${tenant}|${flamegraphMaxNodes}|${node.id}|${window.from}|${window.until}|${selector}`
    : "";

  const needsHistory = tab === "slo" || tab === "instances" || tab === "net";
  const needsDns = tab === "dns";
  const needsProfiles = tab === "cpu" || tab === "memory" || tab === "profiling";
  /** Profiling needs the ranking and flamegraph; CPU/Memory only the series. */
  const profileKind = tab === "profiling" ? "full" : "series";

  const [history, setHistory] = useState<MapHistoryPayload | null>(null);
  const [historySettledKey, setHistorySettledKey] = useState("");
  const [, setHistoryLoading] = useState(false);
  const [dnsHistory, setDnsHistory] = useState<MapHistoryPayload | null>(null);
  const [dnsSettledKey, setDnsSettledKey] = useState("");
  const [, setDnsLoading] = useState(false);
  const [rawUnits, setRawUnits] = useState<ProfileUnit[]>([]);
  const [typesSettledKey, setTypesSettledKey] = useState("");
  const [, setTypesLoading] = useState(false);
  const [profileType, setProfileTypeState] = useState<string | null>(null);
  const [profileData, setProfileData] = useState<ProfileData | null>(null);
  const [profileSettledKey, setProfileSettledKey] = useState("");
  const [profileLoading, setProfileLoading] = useState(false);
  const [topLoading, setTopLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const profileKey = `${key}|${profileType ?? ""}|${profileKind}`;

  const setProfileType = useCallback((name: string) => {
    setProfileTypeState((current) => (current === name ? current : name));
  }, []);

  useEffect(() => {
    setHistory(null);
    setDnsHistory(null);
    setRawUnits([]);
    setProfileTypeState(null);
    setProfileData(null);
    setError(null);
    // An aborted request never reaches its `.finally`, so the new key has to
    // clear the loaders itself. Otherwise switching nodes leaves the panel
    // stuck on a spinner until the next successful fetch settles.
    setHistoryLoading(false);
    setDnsLoading(false);
    setTypesLoading(false);
    setProfileLoading(false);
    setTopLoading(false);
    setHistorySettledKey("");
    setDnsSettledKey("");
    setTypesSettledKey("");
    setProfileSettledKey("");
  }, [key]);

  // ---- network history (SLO / Instances / Network) ----------------------
  useEffect(() => {
    if (!nodeId || !needsHistory) return;
    const cached = historyCache.get(key);
    if (cached) {
      setHistory(cached);
      setHistoryLoading(false);
      setHistorySettledKey(key);
      setError(null);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    setHistoryLoading(true);
    setError(null);
    api
      .serviceMapHistory(
        { from: iso(window.from), until: iso(window.until), buckets: BUCKETS, node: nodeId },
        signal,
      )
      .then((payload) => {
        if (signal.aborted) return;
        cachePut(historyCache, key, payload);
        setHistory(payload);
        setError(null);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setError(errorText(err));
      })
      .finally(() => {
        if (signal.aborted) return;
        setHistoryLoading(false);
        setHistorySettledKey(key);
      });
    return () => controller.abort();
  }, [key, nodeId, needsHistory, window.from, window.until]);

  // ---- DNS history (DNS) ------------------------------------------------
  useEffect(() => {
    if (!nodeId || !needsDns) return;
    if (dnsCache.has(key)) {
      setDnsHistory(dnsCache.get(key) ?? null);
      setDnsLoading(false);
      setDnsSettledKey(key);
      setError(null);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    setDnsLoading(true);
    setError(null);
    api
      .serviceMapHistory(
        {
          from: iso(window.from),
          until: iso(window.until),
          buckets: BUCKETS,
          node: nodeId,
          protocol: "dns",
        },
        signal,
      )
      .then((payload) => {
        if (signal.aborted) return;
        cachePut(dnsCache, key, payload);
        setDnsHistory(payload);
        setError(null);
      })
      .catch(() => {
        // Older servers ignore `protocol=dns`; the tab still works from edges.
        if (signal.aborted) return;
        cachePut(dnsCache, key, null);
        setDnsHistory(null);
      })
      .finally(() => {
        if (signal.aborted) return;
        setDnsLoading(false);
        setDnsSettledKey(key);
      });
    return () => controller.abort();
  }, [key, nodeId, needsDns, window.from, window.until]);

  // ---- profile types (CPU / Memory / Profiling) -------------------------
  useEffect(() => {
    if (!nodeId || !needsProfiles) return;
    const apply = (units: ProfileUnit[]) => {
      setRawUnits(units);
      const preferred =
        tab === "memory"
          ? (pickMemoryType(units) ?? units[0]?.name ?? null)
          : defaultProfileType(units);
      setProfileTypeState((current) => {
        if (!current) return preferred;
        const unit = units.find((item) => item.name === current);
        if (!unit) return preferred;
        if (tab === "memory") return isMemoryType(unit) ? current : preferred;
        if (tab === "cpu" || tab === "profiling") {
          return isCpuType(unit.name) ? current : preferred;
        }
        return current;
      });
    };
    const cached = typesCache.get(key);
    if (cached) {
      apply(cached);
      setTypesLoading(false);
      setTypesSettledKey(key);
      setError(null);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    setTypesLoading(true);
    setError(null);
    const request = selector
      ? api.profileTypes(
          {
            from: iso(window.from),
            until: iso(window.until),
            buckets: BUCKETS,
            selector,
          },
          signal,
        )
      : Promise.resolve({ profile_types: [] });
    request
      .then((types) => {
        if (signal.aborted) return;
        const offered = unitsFor(
          (types.profile_types ?? []).map((row) => ({
            name: row.name,
            unit: row.unit,
            totalValue: row.total_value,
            batchCount: row.batch_count,
            virtual: row.virtual,
          })),
          selector,
        );
        cachePut(typesCache, key, offered);
        apply(offered);
        setError(null);
      })
      .catch(() => {
        if (signal.aborted) return;
        setRawUnits([]);
      })
      .finally(() => {
        if (signal.aborted) return;
        setTypesLoading(false);
        setTypesSettledKey(key);
      });
    return () => controller.abort();
  }, [key, nodeId, selector, needsProfiles, tab, window.from, window.until]);

  // ---- profile data for the selected type --------------------------------
  useEffect(() => {
    if (!nodeId || !needsProfiles) return;
    if (typesSettledKey !== key) return;
    if (!selector || !profileType) {
      setProfileData(null);
      setProfileLoading(false);
      setTopLoading(false);
      setProfileSettledKey(profileKey);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const params: Record<string, string | number> = {
      from: iso(window.from),
      until: iso(window.until),
      buckets: BUCKETS,
      profile_type: profileType,
      selector,
    };

    if (profileKind === "series") {
      const cached = profileCache.get(profileKey);
      if (cached) {
        setProfileData(cached);
        setProfileLoading(false);
        setProfileSettledKey(profileKey);
        setError(null);
        return;
      }
      setProfileLoading(true);
      setProfileSettledKey("");
      setError(null);
      api
        .timeseries(params, signal)
        .then((profile) => {
          if (signal.aborted) return;
          const value: ProfileData = { profile, top: null, flamegraph: null };
          cachePut(profileCache, profileKey, value);
          setProfileData(value);
          setError(null);
        })
        .catch((err: unknown) => {
          if (signal.aborted) return;
          setError(errorText(err));
        })
        .finally(() => {
          if (signal.aborted) return;
          setProfileLoading(false);
          setProfileSettledKey(profileKey);
        });
      return () => controller.abort();
    }

    // Profiling asks the server for one thing only: the same flamegraph query
    // the standalone page runs. The hottest-functions ranking is derived from
    // that tree, so a second `/top` scan no longer competes with it.
    const cachedFlame = flameCache.get(profileKey);
    if (cachedFlame && Date.now() - cachedFlame.at < FLAMEGRAPH_TTL_MS) {
      const payload = cachedFlame.payload;
      setProfileData({ profile: null, top: topFromFlamegraph(payload), flamegraph: payload });
      setProfileLoading(false);
      setTopLoading(false);
      setProfileSettledKey(profileKey);
      setError(null);
      return;
    }
    setProfileLoading(true);
    setProfileSettledKey("");
    setTopLoading(false);
    setError(null);
    setProfileData({ profile: null, top: null, flamegraph: null });

    api
      .flamegraph({ ...params, max_nodes: flamegraphMaxNodes }, signal)
      .then((result) => {
        if (signal.aborted) return;
        const payload = result.total ? result : null;
        const now = Date.now();
        for (const [cacheKey, entry] of flameCache) {
          if (now - entry.at >= FLAMEGRAPH_TTL_MS) flameCache.delete(cacheKey);
        }
        cachePut(flameCache, profileKey, { at: now, payload });
        setProfileData({ profile: null, top: topFromFlamegraph(payload), flamegraph: payload });
        setProfileLoading(false);
        setProfileSettledKey(profileKey);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setError(errorText(err));
        setProfileData({ profile: null, top: null, flamegraph: null });
        setProfileLoading(false);
        setProfileSettledKey(profileKey);
      });

    return () => controller.abort();
  }, [
    key,
    nodeId,
    selector,
    needsProfiles,
    typesSettledKey,
    profileType,
    profileKind,
    profileKey,
    flamegraphMaxNodes,
    window.from,
    window.until,
  ]);

  const units = unitsFor(rawUnits, selector);
  const historyReady = historySettledKey === key;
  const dnsReady = dnsSettledKey === key;
  const typesReady = typesSettledKey === key;
  const profileReady = typesReady && (!profileType || profileSettledKey === profileKey);

  let tabSettled = true;
  let progress = 100;
  if (tab === "slo" || tab === "instances" || tab === "net") {
    tabSettled = historyReady;
    progress = historyReady ? 100 : 0;
  } else if (tab === "dns") {
    tabSettled = dnsReady;
    progress = dnsReady ? 100 : 0;
  } else if (needsProfiles) {
    tabSettled = typesReady && profileReady;
    progress = ((typesReady ? 1 : 0) + (profileReady ? 1 : 0)) * 50;
  }

  return {
    history,
    dnsHistory,
    instances: history?.instances ?? [],
    containers: history?.containers ?? [],
    profileType,
    units,
    profile: profileData?.profile ?? null,
    top: profileData?.top ?? null,
    flamegraph: profileData?.flamegraph ?? null,
    loading: tab === "sql" ? false : !tabSettled,
    profileLoading,
    topLoading,
    baseSettled: historyReady || dnsReady || typesReady,
    profileSettled: profileReady,
    ready: tabSettled,
    tabSettled,
    progress,
    error,
    setProfileType,
  };
}

/** `[[ms, value], …]` from one series of a sparse response. */
export function toTimePoints(
  payload: TimeseriesPayload | null,
  series: number,
): Array<[number, number]> {
  const row = payload?.series?.[series];
  if (!row) return [];
  return row.points
    .map((value, index): [number, number] => [
      (payload.from_ns + index * payload.step_ns) / 1e6,
      value,
    ])
    .filter(([, value]) => Number.isFinite(value));
}

/** Sum of a set of series points: one line instead of n. */
export function totalTimePoints(payload: TimeseriesPayload | null): Array<[number, number]> {
  if (!payload?.series?.length) return [];
  const length = Math.max(...payload.series.map((row) => row.points.length));
  const out: Array<[number, number]> = [];
  for (let index = 0; index < length; index += 1) {
    let sum = 0;
    for (const row of payload.series) sum += row.points[index] ?? 0;
    out.push([(payload.from_ns + index * payload.step_ns) / 1e6, sum]);
  }
  return out;
}

export function seriesTotal(payload: TimeseriesPayload | null): number {
  if (!payload?.series?.length) return 0;
  return payload.series.reduce(
    (sum, row) => sum + row.points.reduce((inner, value) => inner + value, 0),
    0,
  );
}
