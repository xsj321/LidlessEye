// Dashboard state, data loading and URL synchronisation.
//
// This is the piece `app.js` used to be. It stays a plain class subscribed
// through `useSyncExternalStore` instead of becoming a tree of `useState`
// calls, because the interesting part is not "what changed" but the derivation
// chain: a chosen domain plus a bracket produce a query window, and that window
// produces both the request and the URL. Keeping it in one object is what makes
// a URL reproduce a view exactly.
//
// Every mutation goes through `commit()`, which shallow-copies the state (so
// `useSyncExternalStore` sees a new reference), rewrites the hash and notifies.

import { ApiError, api, getTenant, setTenant, subscribeTenantReset } from "./api";
import { buildHash, isAppHash, parseHash } from "./hash";
import type { HashPatch } from "./hash";
import { composeSelector, parseSelector } from "./selector";
import {
  cacheServiceMap,
  clearServiceMapCache,
  getCachedServiceMap,
  serviceMapCacheKey,
} from "./service-map-cache";
import { settingsStore } from "./settings";
import {
  defaultBaseline,
  domainSpanText,
  iso,
  nowNs,
  prepareCompare,
  rangeLabel,
  resolveBaseline,
  resolveCompareWindows,
  resolveDomain,
  resolveWindow,
  durationNs,
} from "./time";
import type { RangeMode, Window } from "./time";
import type {
  DiffPayload,
  FlamegraphPayload,
  LabelFilter,
  LabelValueRow,
  MapMetric,
  ProfileType,
  SeriesRow,
  ServiceMapPayload,
  StatsPayload,
  TimeseriesPayload,
  TopPayload,
  View,
} from "./types";

export interface Banner {
  tone: "error" | "warning";
  title: string;
  detail?: string;
}

export interface EmptyStateInfo {
  title: string;
  hint: string;
  command?: string;
}

export interface OverviewData {
  stats: StatsPayload;
  types: ProfileType[];
  series: SeriesRow[];
}

/**
 * How the allocator filter reads a stack.
 *
 * `inclusive` counts a sample when any frame on its path is inside the
 * allocator (what the allocation path costs the caller); `self` counts a sample
 * only when the leaf frame is (what the allocator itself spends).
 */
export type AllocatorMode = "inclusive" | "self";

/**
 * Allocator families the server can recognise.
 *
 * A value of "any" matches every family it knows, which is what "some allocator
 * is on this path" means before you care which one.
 */
export const ALLOCATORS = ["any", "glibc", "jemalloc", "tcmalloc", "mimalloc"] as const;

/** One-shot navigation intent from a node's SQL tab to the SQL view. */
export interface SqlFocus {
  client?: string;
  query?: string;
  protocol?: string;
  server?: string;
  fingerprint?: string;
  token: number;
}

export interface DashboardState {
  view: View;
  type: string;
  mode: RangeMode;
  range: string;
  domainFrom: number;
  domainUntil: number;
  fromNs: number;
  untilNs: number;
  baseFromNs: number;
  baseUntilNs: number;
  filters: LabelFilter[];
  groupBy: string;
  /**
   * Allocator view of the CPU profile: empty means "off".
   *
   * It is a query-side filter over the frames that are already stored, so it
   * needs no extra collection and applies retroactively to old windows.
   */
  allocator: string;
  allocatorMode: AllocatorMode;
  /** Unfiltered total for the same window, so the share can be stated. */
  allocatorTotal: number | null;
  tenant: string;
  auto: boolean;
  unit: string;
  /** Which counter the service map's time brush draws. */
  mapMetric: MapMetric;
  /** Node whose detail drawer the service map should open (transient). */
  mapNode: string;
  /** Bumped by cross-view navigation to ask the map to centre on `mapNode`. */
  mapCenterNonce: number;
  /** One-shot tab request for the node panel, e.g. arriving from an SQL row. */
  mapTab: string;
  mapTabToken: number;
  /** One-shot filters/selection consumed by the SQL view (transient). */
  sqlFocus: SqlFocus | null;

  ready: boolean;
  loading: boolean;
  /** Bumped by every explicit reload so view-local data (memory) can refetch. */
  refreshTick: number;
  banner: Banner | null;
  build: string;

  tenants: string[];
  profileTypes: string[];
  /** Label names over the last 7 days: what the toolbar and filters offer. */
  labelNames: string[];
  histData: TimeseriesPayload | null;
  histEmpty: boolean;
  dataRange: Window | null;

  flamegraph: FlamegraphPayload | DiffPayload | null;
  top: TopPayload | null;
  series: TimeseriesPayload | null;
  serviceMap: ServiceMapPayload | null;
  overview: OverviewData | null;

  /** Label explorer (own window-scoped name list, independent of the toolbar). */
  explorerNames: string[];
  activeLabel: string | null;
  explorerValues: LabelValueRow[];

  empty: EmptyStateInfo | null;
}

export interface FilterValues {
  values: string[];
  note: string;
}

function initialState(): DashboardState {
  return {
    // The service map is the front door: it is the only view that shows the
    // shape of the system before you pick a function to look at. A URL with an
    // explicit view still wins — see initialize().
    view: "servicemap",
    type: "cpu",
    mode: "relative",
    range: "1h",
    domainFrom: 0,
    domainUntil: 0,
    fromNs: 0,
    untilNs: 0,
    baseFromNs: 0,
    baseUntilNs: 0,
    filters: [],
    groupBy: "",
    allocator: "",
    allocatorMode: "inclusive",
    allocatorTotal: null,
    // Never empty: the header renders this as the current tenant, and a blank
    // one is what "there is nothing here, not even a default" looks like while
    // the tenant list is still loading (or when it cannot be read at all).
    tenant: getTenant() || "default",
    auto: false,
    unit: "nanoseconds",
    mapMetric: "connections",
    mapNode: "",
    mapCenterNonce: 0,
    mapTab: "",
    mapTabToken: 0,
    sqlFocus: null,

    ready: false,
    loading: false,
    refreshTick: 0,
    banner: null,
    build: "",

    tenants: [],
    profileTypes: [],
    labelNames: [],
    histData: null,
    histEmpty: false,
    dataRange: null,

    flamegraph: null,
    top: null,
    series: null,
    serviceMap: null,
    overview: null,

    explorerNames: [],
    activeLabel: null,
    explorerValues: [],

    empty: null,
  };
}

export class DashboardStore {
  private state: DashboardState = initialState();
  private readonly listeners = new Set<() => void>();

  private requestId = 0;
  private histToken = 0;
  /** Aborts the in-flight main query when the view or window changes. */
  private queryAbort: AbortController | null = null;
  /** Aborts the in-flight histogram query independently. */
  private histAbort: AbortController | null = null;
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private lastDomain: Window | null = null;
  /** Invalidates late metadata responses from a previously selected tenant. */
  private tenantEpoch = 0;
  /** Guards label-value requests against each other and against a reload. */
  private labelToken = 0;
  private readonly valueCache = new Map<string, Promise<FilterValues>>();
  private booted = false;
  private unsubscribeTenantReset: (() => void) | null = null;

  // ---- subscription -----------------------------------------------------

  getSnapshot = (): DashboardState => this.state;

  getServerSnapshot = (): DashboardState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(patch: Partial<DashboardState>) {
    this.state = { ...this.state, ...patch };
    this.persistHash();
    for (const listener of this.listeners) listener();
  }

  // ---- time helpers -----------------------------------------------------

  /** Everything the time module needs, read from the current state. */
  private timeState() {
    const s = this.state;
    return {
      mode: s.mode,
      range: s.range,
      domainFrom: s.domainFrom,
      domainUntil: s.domainUntil,
      fromNs: s.fromNs,
      untilNs: s.untilNs,
      baseFromNs: s.baseFromNs,
      baseUntilNs: s.baseUntilNs,
    };
  }

  resolveDomain(): Window {
    return resolveDomain(this.timeState());
  }

  resolveWindow(domain?: Window): Window {
    return resolveWindow(this.timeState(), domain);
  }

  resolveBaseline(domain?: Window, win?: Window): Window {
    return resolveBaseline(this.timeState(), domain, win);
  }

  /** Both diff windows from one clock reading, for requests and the header. */
  resolveCompareWindows() {
    return resolveCompareWindows(this.timeState());
  }

  defaultBaseline() {
    return defaultBaseline(this.timeState());
  }

  domainSpanText(): string {
    return domainSpanText(this.resolveDomain());
  }

  rangeLabel(): string {
    return rangeLabel(this.state.range);
  }

  // ---- boot -------------------------------------------------------------

  /** Idempotent: React strict mode mounts effects twice in development. */
  initialize() {
    if (this.booted) return;
    this.booted = true;
    this.unsubscribeTenantReset = subscribeTenantReset(this.onTokenTenantReset);

    // `?tenant=acme` is the link form people paste around; the hash carries it
    // too, but the query string is what a bookmark or a chat message tends to
    // have. Read it before the hash so an explicit hash param still wins.
    const queryTenant = new URLSearchParams(window.location.search).get("tenant");
    let tenant = getTenant();
    if (queryTenant) {
      tenant = queryTenant;
      setTenant(queryTenant);
    }

    this.state = { ...this.state, tenant };

    const patch = parseHash(window.location.hash);
    this.applyPatch(patch);
    // Only a bare URL picks up the preferences. Once a view or range is in the
    // hash the link is a description of a screen, not a request for defaults.
    const settings = settingsStore.getSnapshot();
    if (!patch.view) this.state = { ...this.state, view: settings.defaultView };
    if (this.state.mode === "relative" && !patch.range) {
      this.state = { ...this.state, range: settings.defaultRange };
    }
    // A link straight into the compare tab skips `setView`, which is where the
    // two windows are normally prepared. Without this the comparison window is
    // the whole domain and the baseline is its first half: a diff that
    // overlaps itself and reads as a 2% change across two different spans.
    if (this.state.view === "compare") {
      const prepared = prepareCompare(this.timeState());
      if (prepared) this.state = { ...this.state, ...prepared };
    }
    this.lastDomain = this.resolveDomain();

    window.addEventListener("hashchange", this.onHashChange);
    window.addEventListener("keydown", this.onGlobalKeyDown);

    void this.bootstrap();
  }

  destroy() {
    window.removeEventListener("hashchange", this.onHashChange);
    window.removeEventListener("keydown", this.onGlobalKeyDown);
    this.unsubscribeTenantReset?.();
    this.unsubscribeTenantReset = null;
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
    this.booted = false;
  }

  private onHashChange = () => {
    // In-page anchors (`#main`) are not app state; reloading on them reset the
    // window and fired a bogus query.
    if (!isAppHash(window.location.hash)) return;
    const patch = parseHash(window.location.hash);
    this.applyPatch(patch);
    this.lastDomain = this.resolveDomain();
    this.setView(this.state.view);
  };

  /** `R` reloads, like the button. Ignored while typing in a control. */
  private onGlobalKeyDown = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement | null)?.matches?.("input, select, textarea")) return;
    if (event.key === "r" || event.key === "R") {
      void this.reload({ force: true });
      void this.loadHistogram();
    }
  };

  private async bootstrap() {
    await this.loadTenants();
    void this.loadStats();
    await this.loadProfileTypes();
    await this.loadLabelNames();
    this.commit({ ready: true });
    void this.reload();
    void this.loadHistogram();

    try {
      const info = await api.version();
      this.commit({ build: `v${info.version}` });
    } catch {
      this.commit({ build: "offline" });
    }
  }

  private applyPatch(patch: HashPatch) {
    if (patch.view) this.state = { ...this.state, view: patch.view };
    if (patch.type) this.state = { ...this.state, type: patch.type };
    if (patch.mode) this.state = { ...this.state, mode: patch.mode };
    if (patch.range) this.state = { ...this.state, range: patch.range };
    if (patch.domainFrom !== undefined) this.state = { ...this.state, domainFrom: patch.domainFrom };
    if (patch.domainUntil !== undefined) this.state = { ...this.state, domainUntil: patch.domainUntil };
    if (patch.fromNs !== undefined) this.state = { ...this.state, fromNs: patch.fromNs };
    if (patch.untilNs !== undefined) this.state = { ...this.state, untilNs: patch.untilNs };
    if (patch.baseFromNs !== undefined) this.state = { ...this.state, baseFromNs: patch.baseFromNs };
    if (patch.baseUntilNs !== undefined) this.state = { ...this.state, baseUntilNs: patch.baseUntilNs };
    if (patch.filters) this.state = { ...this.state, filters: patch.filters };
    if (patch.groupBy !== undefined) this.state = { ...this.state, groupBy: patch.groupBy };
    if (patch.node !== undefined) this.state = { ...this.state, mapNode: patch.node };
    if (patch.tenant) {
      this.state = { ...this.state, tenant: patch.tenant };
      setTenant(patch.tenant);
    }
  }

  private persistHash() {
    const next = buildHash({
      view: this.state.view,
      type: this.state.type,
      filters: this.state.filters,
      groupBy: this.state.groupBy,
      tenant: this.state.tenant,
      mapNode: this.state.mapNode,
      ...this.timeState(),
    });
    if (window.location.hash !== next) history.replaceState(null, "", next);
  }

  // ---- view -------------------------------------------------------------

  setView(view: View) {
    this.state = {
      ...this.state,
      view,
      activeLabel: null,
      empty: null,
      // A node drawer only belongs to the map. Cross-view navigation sets the
      // target fields before switching, so entering the map keeps them.
      mapNode: view === "servicemap" ? this.state.mapNode : "",
      mapCenterNonce: view === "servicemap" ? this.state.mapCenterNonce : 0,
      mapTab: view === "servicemap" ? this.state.mapTab : "",
      mapTabToken: view === "servicemap" ? this.state.mapTabToken : 0,
      // Drop the previous view's payload. Keeping it would flash a table of
      // the old window under the new tab until the request lands — and a
      // `tbody tr` that exists is indistinguishable from freshly loaded data.
      flamegraph: null,
      top: null,
      series: null,
      serviceMap: null,
      overview: null,
      explorerNames: [],
      explorerValues: [],
    };

    // Prepare both windows even when we were already on compare: a URL change
    // (hash navigation) can move the domain while `view` stays "compare", and
    // skipping preparation let the default baseline overlap the comparison.
    if (view === "compare") {
      const patched = prepareCompare(this.timeState());
      if (patched) {
        this.state = { ...this.state, ...patched };
      }
    }
    this.commit({});
    void this.reload();
    void this.loadHistogram();
  }

  /** Select a node in the service map drawer, or clear the selection. */
  setMapNode(node: string | null) {
    const mapNode = node ?? "";
    if (mapNode === this.state.mapNode) return;
    this.commit({ mapNode, mapTab: "" });
  }

  /**
   * Open a node's detail from another view (the SQL page). `tab` lets the
   * caller land on the tab that explains the jump — an SQL row opens SQL.
   */
  openServiceMapNode(node: string, tab?: string) {
    if (!node) return;
    this.state = {
      ...this.state,
      mapNode: node,
      mapCenterNonce: this.state.mapCenterNonce + 1,
      mapTab: tab ?? "",
      mapTabToken: this.state.mapTabToken + 1,
    };
    if (this.state.view !== "servicemap") this.setView("servicemap");
    else this.commit({});
  }

  /** Mark a one-shot node-panel tab request as handled. */
  consumeMapTab(token: number) {
    if (this.state.mapTabToken !== token || this.state.mapTab === "") return;
    this.commit({ mapTab: "" });
  }

  /** Open the SQL view filtered for a node or preselect a statement. */
  openSql(focus: Omit<SqlFocus, "token">) {
    const sqlFocus: SqlFocus = {
      ...focus,
      token: (this.state.sqlFocus?.token ?? 0) + 1,
    };
    this.state = { ...this.state, sqlFocus };
    if (this.state.view !== "sql") this.setView("sql");
    else this.commit({});
  }

  /** Mark a one-shot SQL navigation intent as handled. */
  consumeSqlFocus(token: number) {
    if (this.state.sqlFocus?.token !== token) return;
    this.commit({ sqlFocus: null });
  }

  // ---- toolbar actions --------------------------------------------------

  setTenantId(tenant: string) {
    if (tenant === this.state.tenant) return;
    this.adoptTenant(tenant);
  }

  /**
   * A 403 showed the token belongs to another tenant. api.ts has already
   * dropped the stored header; rebuild the store the same way a manual switch
   * does so the URL, header, caches and in-flight answers agree.
   */
  private onTokenTenantReset = () => {
    if (this.state.tenant === "") return;
    this.adoptTenant("");
  };

  private adoptTenant(tenant: string) {
    // A tenant switch is a new generation for every request. Abort what is in
    // flight and invalidate late responses before any metadata is fetched:
    // otherwise the previous tenant's slow query lands after the commit and
    // writes its data over the new tenant's screen.
    this.tenantEpoch++;
    this.requestId++;
    this.histToken++;
    this.labelToken++;
    this.abortPrevious("query");
    this.abortPrevious("hist");
    setTenant(tenant);
    this.valueCache.clear();
    clearServiceMapCache();
    this.commit({
      tenant,
      profileTypes: [],
      labelNames: [],
      explorerNames: [],
      explorerValues: [],
      activeLabel: null,
      histData: null,
      histEmpty: false,
      dataRange: null,
      flamegraph: null,
      top: null,
      series: null,
      serviceMap: null,
      overview: null,
      empty: null,
      banner: null,
    });
    void this.loadStats();
    void this.loadProfileTypes().then(() => {
      void this.loadLabelNames();
      void this.reload();
      void this.loadHistogram();
    });
  }

  setType(type: string) {
    this.commit({ type });
    void this.reload();
    void this.loadHistogram();
  }

  setGroupBy(groupBy: string) {
    this.commit({ groupBy });
    void this.reload();
    void this.loadHistogram();
  }

  /**
   * Switch the CPU profile to the allocator view.
   *
   * This only changes query parameters: the allocator frames are already in the
   * stored stacks, so the filter costs nothing to collect and works on every
   * window that was ever recorded.
   */
  setAllocator(allocator: string, mode?: AllocatorMode) {
    this.commit({ allocator, ...(mode ? { allocatorMode: mode } : {}) });
    void this.reload();
  }

  setAllocatorMode(allocatorMode: AllocatorMode) {
    this.commit({ allocatorMode });
    void this.reload();
  }

  /**
   * Switch what the map's time brush plots.
   *
   * Only the brush changes, not the map: the three counters describe the same
   * connections, and asking the server for a new bucket array is cheaper than
   * re-fetching the topology that has not changed.
   */
  setMapMetric(mapMetric: MapMetric) {
    if (mapMetric === this.state.mapMetric) return;
    this.commit({ mapMetric });
    void this.loadHistogram();
  }

  setAuto(auto: boolean) {
    this.commit({ auto });
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
    if (!auto) return;
    // Anchor the shift calculation at the moment auto-refresh starts. A stale
    // lastDomain from an earlier session made the first tick jump the brush by
    // the entire idle gap.
    this.lastDomain = this.resolveDomain();
    this.autoTimer = setInterval(() => {
      // The flamegraph is a still picture: the reader pans and zooms it while
      // deciding where a hot frame comes from. Sliding the window under them
      // re-fetches and re-lays out the same tree, so the view opt out of the
      // tick and resumes when the user leaves it.
      if (this.state.view === "flamegraph") return;
      // A relative domain follows the clock; the bracket moves with it so the
      // same sub-interval stays selected. An absolute domain is pinned.
      if (this.state.mode === "relative") {
        const domain = this.resolveDomain();
        const shift = this.lastDomain ? domain.until - this.lastDomain.until : 0;
        if (shift > 0) {
          const next: Partial<DashboardState> = {};
          if (this.state.fromNs) {
            next.fromNs = this.state.fromNs + shift;
            next.untilNs = this.state.untilNs + shift;
          }
          if (this.state.baseFromNs) {
            next.baseFromNs = this.state.baseFromNs + shift;
            next.baseUntilNs = this.state.baseUntilNs + shift;
          }
          this.state = { ...this.state, ...next };
        }
        this.lastDomain = domain;
      }
      this.commit({});
      void this.reload({ force: true });
      void this.loadHistogram();
    }, settingsStore.getSnapshot().autoRefreshMs);
  }

  /** Re-arm the interval after the refresh period changes in Settings. */
  refreshAuto() {
    if (this.state.auto) this.setAuto(true);
  }

  setRelativeRange(preset: string) {
    this.state = {
      ...this.state,
      mode: "relative",
      range: preset,
      domainFrom: 0,
      domainUntil: 0,
      fromNs: 0,
      untilNs: 0,
      baseFromNs: 0,
      baseUntilNs: 0,
    };
    this.afterTimeChange();
  }

  setAbsoluteDomain(from: number, until: number) {
    if (!(until > from)) {
      this.setBanner({ tone: "warning", title: "`From` must be earlier than `To`." });
      return;
    }
    this.setBanner(null);
    this.state = {
      ...this.state,
      mode: "absolute",
      domainFrom: Math.round(from),
      domainUntil: Math.round(until),
      fromNs: Math.round(from),
      untilNs: Math.round(until),
      baseFromNs: 0,
      baseUntilNs: 0,
    };
    this.afterTimeChange();
  }

  /**
   * Snapshot mode: one instant, and the query window is the minute before it.
   *
   * The instant is stored in `domainUntil` so every existing consumer of the
   * timerange keeps working: the histogram still has a domain, the URL still
   * has one number to carry, and the brush moves the instant without also
   * having to describe a width.
   */
  setInstant(at: number) {
    // A window that ends *now* is empty: the newest batch is still open, so a
    // batch only counts once it is complete. Standing two minutes back puts the
    // instant on data that exists, which is what "the state at 10:20" means to
    // someone reading the page.
    const anchor = Math.min(Math.round(at), Math.round((Date.now() - 120_000) * 1e6));
    this.state = {
      ...this.state,
      mode: "instant",
      domainFrom: Math.round(anchor - 3_600_000_000_000),
      domainUntil: anchor,
      fromNs: 0,
      untilNs: 0,
      baseFromNs: 0,
      baseUntilNs: 0,
    };
    this.afterTimeChange();
  }

  /** Switched with the Relative/Absolute control. */
  setMode(mode: RangeMode) {
    if (mode === this.state.mode) return;
    if (mode === "relative") {
      this.setRelativeRange(this.state.range === "custom" ? "1h" : this.state.range);
      return;
    }
    // Switching to absolute keeps the range you are looking at, so the picker
    // opens with something meaningful in it.
    const win = this.resolveWindow();
    this.setAbsoluteDomain(win.from, win.until);
  }

  private afterTimeChange() {
    this.lastDomain = this.resolveDomain();
    this.commit({});
    void this.reload();
    void this.loadHistogram();
  }

  /** A brush gesture finished: this is the window queries use. */
  setWindow(from: number, until: number) {
    this.commit({ fromNs: from, untilNs: until });
    void this.reload();
  }

  setBaseline(from: number, until: number) {
    this.commit({ baseFromNs: from, baseUntilNs: until });
    void this.reload();
  }

  /**
   * Swap what is compared against what, keeping both windows intact. Reading a
   * diff backwards is common ("what grew" vs "what shrank"), and the
   * alternative was dragging two brushes to exchange them.
   */
  swapBaseline() {
    const baseline = this.resolveBaseline();
    const win = this.resolveWindow();
    this.commit({
      fromNs: baseline.from,
      untilNs: baseline.until,
      baseFromNs: win.from,
      baseUntilNs: win.until,
    });
    void this.reload();
  }

  resetWindowToDomain() {
    const domain = this.resolveDomain();
    this.setWindow(domain.from, domain.until);
  }

  // ---- filters ----------------------------------------------------------

  setFilters(filters: LabelFilter[]) {
    this.valueCache.clear();
    this.commit({ filters });
    void this.reload();
    void this.loadHistogram();
  }

  /** Turn one matcher into the whole selector, then jump to the flamegraph. */
  filterByLabel(label: string, value: string) {
    this.valueCache.clear();
    this.commit({ filters: [{ label, op: "=", value }], activeLabel: label });
    this.setView("flamegraph");
  }

  /**
   * Jump from a service-map node to the profiles behind it.
   *
   * The map knows a node as `namespace/workload`; the profiles behind it carry
   * several labels, so the caller passes the exact matchers (namespace plus
   * workload, or `service_name` for a ClusterIP). Replacing the filter bar
   * rather than appending keeps the drill-down predictable: what you click is
   * what you see.
   */
  showProfile(filters: LabelFilter[], type?: string) {
    this.valueCache.clear();
    this.commit({
      filters,
      activeLabel: null,
      ...(type ? { type } : {}),
    });
    this.setView("flamegraph");
  }

  async filterValues(label: string): Promise<FilterValues> {
    const others = composeSelector(
      this.state.filters.filter((filter) => !filter.raw && filter.label !== label),
    );
    const domain = this.resolveDomain();
    const key = `${this.state.tenant}|${label}|${others}|${domain.from}|${domain.until}`;
    const cached = this.valueCache.get(key);
    if (cached) return cached;

    const fetchValues = async (from: number, until: number) => {
      const params: Record<string, string> = { from: iso(from), until: iso(until) };
      if (others) params.selector = others;
      const result = await api.labelValues(label, params);
      return (result.values ?? []).map((row) => row.value);
    };

    const promise = (async (): Promise<FilterValues> => {
      let values: string[] = [];
      try {
        values = await fetchValues(domain.from, domain.until);
      } catch {
        values = [];
      }
      if (values.length) return { values, note: "" };
      // An empty chosen range must not dead-end the picker: offer what exists
      // elsewhere, with a note saying so.
      try {
        const until = nowNs();
        const wide = await fetchValues(until - 7 * 86_400e9, until);
        if (wide.length) {
          return {
            values: wide,
            note: "No values in the selected range — showing the last 7 days",
          };
        }
      } catch {
        /* fall through with the empty list */
      }
      return { values, note: "No values found in the selected range" };
    })();

    this.valueCache.set(key, promise);
    return promise;
  }

  // ---- banner -----------------------------------------------------------

  setBanner(banner: Banner | null) {
    this.commit({ banner });
  }

  /** Cancel the previous query before starting a new one. */
  private abortPrevious(signal: "query" | "hist"): AbortSignal {
    if (signal === "query") {
      this.queryAbort?.abort();
      this.queryAbort = new AbortController();
      return this.queryAbort.signal;
    }
    this.histAbort?.abort();
    this.histAbort = new AbortController();
    return this.histAbort.signal;
  }

  private static isAbort(err: unknown): boolean {
    return err instanceof Error && err.name === "AbortError";
  }

  private handleError(err: unknown) {
    if (DashboardStore.isAbort(err)) return;
    if (err instanceof ApiError && err.status === 401) {
      this.setBanner({
        tone: "warning",
        title: "This server requires an API token.",
        detail:
          "Run localStorage.setItem('lidlesseye.token', '…') in the console and reload.",
      });
      return;
    }
    if (err instanceof ApiError && err.status === 403) {
      this.setBanner({
        tone: "warning",
        title: err.message,
        detail:
          "Switch tenant with the Tenant selector, or clear lidlesseye.tenant in localStorage.",
      });
      return;
    }
    if (err instanceof ApiError && err.status === 429) {
      this.setBanner({ tone: "warning", title: err.message });
      return;
    }
    this.setBanner({
      tone: "error",
      title: "Request failed",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // ---- loading ----------------------------------------------------------

  private queryParams(domain?: Window) {
    const win = this.resolveWindow(domain);
    const params: Record<string, string> = {
      profile_type: this.state.type,
      from: iso(win.from),
      until: iso(win.until),
    };
    const selector = composeSelector(this.state.filters);
    if (selector) params.selector = selector;
    if (this.state.groupBy && this.state.view !== "compare") {
      params.group_by = this.state.groupBy;
    }
    // Off means "absent", not `allocator=none`: the server treats a missing
    // parameter as the unfiltered profile, and inventing a value for "off"
    // would make the two sides disagree about what the default is.
    if (this.state.allocator) {
      params.allocator = this.state.allocator;
      params.mode = this.state.allocatorMode;
    }
    return params;
  }

  private diffParams() {
    // One domain snapshot for both windows. With relative time, resolving the
    // comparison and the baseline separately moved their boundaries by a few
    // milliseconds; because a batch counts when it merely overlaps a window,
    // that showed up as a large, fictitious increase or decrease even when the
    // two brushes were dragged onto the same spot.
    const { window, baseline } = this.resolveCompareWindows();
    const params = this.queryParams({
      from: window.from,
      until: window.until,
    });
    params.baseline_from = iso(baseline.from);
    params.baseline_until = iso(baseline.until);
    return params;
  }

  /**
   * Re-run the current view's query.
   *
   * `force` skips the service map's browser-side cache: an explicit Refresh,
   * `R`, the toolbar retry and the auto-refresh tick want fresh data from the
   * server; switching views uses the cache so the drawing is not rebuilt from
   * a late answer.
   */
  async reload(options?: { force?: boolean }) {
    const id = ++this.requestId;
    // A new query supersedes the previous one: cancel it in the browser so the
    // connection is freed and the server can interrupt its DuckDB scan.
    const signal = this.abortPrevious("query");
    const params = this.queryParams();
    this.commit({
      banner: null,
      loading: true,
      empty: null,
      refreshTick: this.state.refreshTick + 1,
    });

    try {
      const view = this.state.view;

      if (view === "memory" || view === "sql" || view === "debug") {
        // These views own their data fetching; the tick above is the signal
        // that a global Refresh/R asked them to refetch. No profile query exists.
        return;
      }

      if (view === "overview") {
        const [stats, types, series] = await Promise.all([
          api.stats(signal),
          api.profileTypes(params, signal),
          api.series(params, signal),
        ]);
        if (id !== this.requestId) return;
        this.commit({
          overview: { stats, types: types.profile_types ?? [], series: series.series ?? [] },
        });
        return;
      }

      if (view === "flamegraph") {
        const maxNodes = settingsStore.getSnapshot().flamegraphMaxNodes;
        const result = await api.flamegraph({ ...params, max_nodes: maxNodes }, signal);
        if (id !== this.requestId) return;
        // With the allocator filter on, the share ("0.8 % of CPU") is the part
        // that decides whether a Hook is worth its budget, so the unfiltered
        // total for the same window is fetched too. One extra query, only when
        // the filter is on, and only the total is kept.
        let allocatorTotal: number | null = null;
        if (this.state.allocator) {
          const { allocator: _allocator, mode: _mode, ...plain } = params;
          const all = await api.flamegraph({ ...plain, max_nodes: 16 }, signal);
          if (id !== this.requestId) return;
          allocatorTotal = all.total ?? null;
        }
        if (!result.total) {
          this.commit({ flamegraph: null, empty: this.emptyFlamegraph(), allocatorTotal });
          return;
        }
        this.commit({ flamegraph: result, allocatorTotal });
        return;
      }

      if (view === "compare") {
        const result = await api.diff({
          ...this.diffParams(),
          max_nodes: settingsStore.getSnapshot().flamegraphMaxNodes,
        }, signal);
        if (id !== this.requestId) return;
        if (!result.total_left && !result.total_right) {
          this.commit({
            flamegraph: null,
            empty: {
              title: "Nothing to compare",
              hint: "Neither window has samples for this profile and filter.",
            },
          });
          return;
        }
        this.commit({ flamegraph: result });
        return;
      }

      if (view === "top") {
        const result = await api.top(params, signal);
        if (id !== this.requestId) return;
        if (!result.items.length) {
          this.commit({
            top: null,
            empty: {
              title: "Nothing in this range",
              hint: "No stacks matched the selected profile and filters.",
            },
          });
          return;
        }
        this.commit({ top: result });
        return;
      }

      if (view === "timeseries") {
        const unit = await this.unitFor(this.state.type, params, signal);
        if (id !== this.requestId) return;
        const result = await api.timeseries(params, signal);
        if (id !== this.requestId) return;
        this.commit({ series: result, unit });
        return;
      }

      if (view === "labels") {
        await this.loadLabels(id, params, signal);
        return;
      }

      if (view === "servicemap") {
        // The map is a network view: `profile_type` would be ignored by the
        // server, and the selector would only make the map lie about its
        // completeness. Only the window is sent.
        //
        // The topology is a function of the tenant and the chosen window, so a
        // tab keeps the last answer and switching views does not re-query it:
        // the late answer used to replace the drawing, read as a flicker, and
        // hold up the map on every visit. An explicit refresh passes `force`
        // and always asks the server.
        const win = this.resolveWindow();
        const key = serviceMapCacheKey({
          tenant: this.state.tenant,
          mode: this.state.mode,
          range: this.state.range,
          domainFrom: this.state.domainFrom,
          domainUntil: this.state.domainUntil,
          fromNs: this.state.fromNs,
          untilNs: this.state.untilNs,
        });
        const cached = options?.force ? null : getCachedServiceMap(key);
        const result =
          cached ?? (await api.serviceMap({ from: iso(win.from), until: iso(win.until) }, signal));
        if (id !== this.requestId) return;
        if (!cached) cacheServiceMap(key, result);
        if (!result.nodes?.length && !result.edges?.length) {
          this.commit({
            serviceMap: null,
            empty: {
              title: "No traffic in this range",
              hint: "The service map is built from the pods' TCP tables on each node. Widen the range, or check that the agent is running with pod metadata enabled.",
            },
          });
          return;
        }
        this.commit({ serviceMap: result });
      }
    } catch (err) {
      if (id !== this.requestId) return;
      this.handleError(err);
    } finally {
      if (id === this.requestId) this.commit({ loading: false });
    }
  }

  private emptyFlamegraph(): EmptyStateInfo {
    const tenantFlag = this.state.tenant ? ` --tenant ${this.state.tenant}` : "";
    return {
      title: "No samples yet",
      hint: this.state.tenant
        ? `Tenant "${this.state.tenant}" has no data in this range. Widen the range, or switch tenant.`
        : "Start an agent on a machine with eBPF enabled, or point an existing one here.",
      command: `lidlesseye collect --server http://${window.location.host}${tenantFlag} --frequency 99`,
    };
  }

  private async unitFor(type: string, params: Record<string, string>, signal?: AbortSignal) {
    try {
      const types = await api.profileTypes(params, signal);
      const match = (types.profile_types ?? []).find((row) => row.name === type);
      return match?.unit ?? "nanoseconds";
    } catch {
      return "nanoseconds";
    }
  }

  private async loadLabels(id: number, params: Record<string, string>, signal?: AbortSignal) {
    const token = ++this.labelToken;
    const names = await api.labelNames(params, signal);
    if (id !== this.requestId || token !== this.labelToken) return;
    const list = names.label_names ?? [];
    const active =
      this.state.activeLabel && list.includes(this.state.activeLabel)
        ? this.state.activeLabel
        : (list.find((name) => name !== "service_name") ?? list[0] ?? null);
    this.commit({ explorerNames: list, activeLabel: active, explorerValues: [] });
    if (!active) return;
    const values = await api.labelValues(active, params, signal);
    if (id !== this.requestId || token !== this.labelToken || this.state.activeLabel !== active) return;
    this.commit({ explorerValues: values.values ?? [] });
  }

  /** Pick a label in the explorer and load its values for the current window. */
  async selectLabel(name: string) {
    if (!name || name === this.state.activeLabel) return;
    this.commit({ activeLabel: name, explorerValues: [] });
    const id = this.requestId;
    const token = ++this.labelToken;
    const params = this.queryParams();
    try {
      const values = await api.labelValues(name, params);
      if (id !== this.requestId || token !== this.labelToken) return;
      this.commit({ explorerValues: values.values ?? [] });
    } catch (err) {
      if (id !== this.requestId || token !== this.labelToken) return;
      this.handleError(err);
    }
  }

  // ---- histogram --------------------------------------------------------

  /** Refresh the histogram over the domain; single-flighted. */
  async loadHistogram() {
    const token = ++this.histToken;
    const signal = this.abortPrevious("hist");
    const domain = this.resolveDomain();
    const buckets = settingsStore.getSnapshot().histogramBuckets;

    // The map describes connections, not CPU samples. Drawing the CPU
    // timeseries underneath it made the height of each bar mean something
    // unrelated to the nodes above, so this view asks for the map's own
    // counters instead. The timeseries envelope is reused so the brush has one
    // format.
    if (this.state.view === "servicemap") {
      try {
        const metric = this.state.mapMetric;
        const payload = await api.serviceMapHistogram({
          from: iso(domain.from),
          until: iso(domain.until),
          buckets,
          metric,
        }, signal);
        if (token !== this.histToken) return;
        const points = payload.points ?? [];
        const data: TimeseriesPayload = {
          from_ns: payload.from_ns,
          until_ns: payload.until_ns,
          step_ns: payload.step_ns,
          series: [{ service_name: payload.metric ?? metric, points }],
        };
        this.commit({ histData: data, histEmpty: points.every((point) => !point) });
      } catch {
        // Decoration on top of a working map: a failed histogram must not
        // blank the view.
      }
      return;
    }

    const selector = composeSelector(this.state.filters);
    const params: Record<string, string | number> = {
      profile_type: this.state.type,
      from: iso(domain.from),
      until: iso(domain.until),
      buckets,
    };
    if (selector) params.selector = selector;
    try {
      const payload = await api.timeseries(params, signal);
      if (token !== this.histToken) return;
      const empty = (payload.series ?? []).every((series) =>
        (series.points ?? []).every((point) => !point),
      );
      this.commit({ histData: payload, histEmpty: empty });
    } catch {
      // The histogram is decoration on top of a working query path; a failure
      // here (token expiry, transient 5xx) must not blank the views.
    }
  }

  async loadStats() {
    const epoch = this.tenantEpoch;
    try {
      const stats = await api.stats();
      if (epoch !== this.tenantEpoch) return;
      const store = stats?.store ?? {};
      this.commit({
        dataRange:
          store.earliest_ns && store.latest_ns
            ? { from: store.earliest_ns, until: store.latest_ns }
            : null,
      });
    } catch {
      if (epoch !== this.tenantEpoch) return;
      this.commit({ dataRange: null });
    }
  }

  /** "No samples here" escape hatch: jump to the range that has data. */
  useDataRange() {
    const range = this.state.dataRange;
    if (!range) return;
    this.setAbsoluteDomain(range.from, range.until);
  }

  // ---- populating the toolbar -------------------------------------------

  private async loadTenants() {
    try {
      const result = await api.tenants();
      const list = (result.tenants ?? []).map((row) => row.id);
      if (!list.length) list.push("default");
      if (this.state.tenant && !list.includes(this.state.tenant)) list.push(this.state.tenant);
      const tenant = this.state.tenant || (list[0] ?? "default");
      // The request layer reads the tenant from storage, so choosing one here
      // has to be persisted too. Without this the first query went to the
      // server's default tenant while the selector already displayed another —
      // the empty state then blamed the wrong tenant.
      setTenant(tenant);
      this.commit({ tenants: list, tenant });
    } catch (err) {
      // A tenant-scoped token cannot enumerate tenants; that is fine.
      if (!(err instanceof ApiError && (err.status === 403 || err.status === 401))) {
        this.handleError(err);
      }
      this.commit({ tenants: [], tenant: this.state.tenant || "default" });
    }
  }

  private async loadProfileTypes() {
    const epoch = this.tenantEpoch;
    try {
      const win = this.resolveWindow();
      const result = await api.profileTypes({ from: iso(win.from), until: iso(win.until) });
      if (epoch !== this.tenantEpoch) return;
      const types = (result.profile_types ?? []).map((row) => row.name);
      if (!types.includes("cpu")) types.unshift("cpu");
      const type = types.includes(this.state.type) ? this.state.type : (types[0] ?? "cpu");
      this.commit({ profileTypes: types, type });
    } catch (err) {
      if (epoch !== this.tenantEpoch) return;
      this.handleError(err);
    }
  }

  private async loadLabelNames() {
    const epoch = this.tenantEpoch;
    try {
      const result = await api.labelNames({ from: "now-7d", until: "now" });
      if (epoch !== this.tenantEpoch) return;
      const names = (result.label_names ?? []).filter((name) => name !== "service_name");
      this.commit({ labelNames: names });
    } catch {
      /* grouping is optional */
    }
  }
}

/** One store per page: the URL is the only other source of truth. */
export const dashboardStore = new DashboardStore();

export { parseSelector };
