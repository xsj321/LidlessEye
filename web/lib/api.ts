// Thin wrapper over the LidlessEye HTTP API.
//
// Every call goes through `request()`, which attaches the bearer token (kept in
// localStorage) and turns non-2xx responses into `ApiError`s that carry the
// server's own error message.

import type {
  AgentDiagnostics,
  DiffPayload,
  FlamegraphPayload,
  LabelNamesPayload,
  LabelValuesPayload,
  MapHistogramPayload,
  DirectivesPayload,
  MapHistoryPayload,
  CapabilityPayload,
  MemoryCoveragePayload,
  MemoryProcessPayload,
  ProfileTypesPayload,
  SeriesPayload,
  ServiceMapPayload,
  SqlInsightsPayload,
  StatsPayload,
  TenantsPayload,
  TimeseriesPayload,
  TopPayload,
  VersionPayload,
} from "./types";

const TOKEN_KEY = "lidlesseye.token";
const TENANT_KEY = "lidlesseye.tenant";

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * A panel reload deliberately cancels its previous query. Callers must ignore
 * that cancellation rather than show an error banner for a superseded answer.
 */
export function isSupersededError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof ApiError && error.status === 499) ||
    (error instanceof Error && error.message.includes("was superseded by a newer one"))
  );
}

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private mode: the token simply does not persist */
  }
}

/** Tenant the dashboard reads and writes. Empty means "server default". */
export function getTenant(): string {
  try {
    return localStorage.getItem(TENANT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setTenant(tenant: string): void {
  try {
    if (tenant) localStorage.setItem(TENANT_KEY, tenant);
    else localStorage.removeItem(TENANT_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Someone dropped a tenant header because the token is scoped to another
 * tenant. The store has to learn about it: clearing localStorage alone left the
 * header, the URL and the caches pointing at a tenant the server refuses.
 */
const tenantResetListeners = new Set<() => void>();

export function subscribeTenantReset(listener: () => void): () => void {
  tenantResetListeners.add(listener);
  return () => {
    tenantResetListeners.delete(listener);
  };
}

function notifyTenantReset(): void {
  setTenant("");
  for (const listener of tenantResetListeners) {
    try {
      listener();
    } catch {
      /* one bad subscriber must not stop the retry */
    }
  }
}

export type QueryParams = Record<string, string | number | undefined | null>;

/**
 * Which browser tab this is, for as long as the page lives.
 *
 * The server keeps one live query per (client, panel) so dragging the time axis
 * stops the answer nobody wants instead of stacking it up until the process runs
 * out of memory. Two tabs are two clients: sharing an id would make one tab's
 * reload cancel the other's panel, which looks like a broken dashboard.
 *
 * `sessionStorage` rather than `localStorage` for exactly that reason — it is
 * per tab, and it survives a reload within the tab, so a refresh does not look
 * like a new client.
 */
function clientId(): string {
  const key = "lidlesseye.client";
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const created = crypto.randomUUID();
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    // Private mode or no storage: a fresh id per page load is still correct,
    // it just means a reload starts a new slot instead of reusing one.
    return Math.random().toString(36).slice(2);
  }
}

const CLIENT_ID = clientId();

function buildQuery(params: QueryParams | undefined): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

/** Range of a query in milliseconds, or null when the bounds are relative. */
function spanMs(params: QueryParams): number | null {
  const parse = (value: QueryParams[string]): number | null => {
    if (value === undefined || value === null) return null;
    const ms = typeof value === "number" ? value : Date.parse(String(value));
    return Number.isFinite(ms) ? ms : null;
  };
  const from = parse(params.from);
  const until = parse(params.until);
  if (from === null || until === null) return null;
  return until - from;
}

/**
 * Wide ranges stream their flamegraph instead of fetching one large body.
 *
 * One hour is the point where the JSON for a busy service stops being a page
 * asset and starts being the largest object the server builds for a query.
 * The streamed form arrives as newline-delimited `meta` + `nodes` lines, so
 * the server serialises one chunk at a time and the canvas can draw what has
 * arrived while the rest is still being written.
 */
const STREAM_MIN_SPAN_MS = 60 * 60 * 1000;

async function request<T>(
  path: string,
  params?: QueryParams,
  init?: RequestInit,
): Promise<T> {
  // An aborted fetch throws an AbortError; callers treat that as a superseded
  // query, not a failure. Let it propagate verbatim.
  const headers = new Headers(init?.headers);
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const tenant = getTenant();
  // `X-Tenant-Id` is the alias the server accepts whatever `--tenant-header`
  // is set to, so the dashboard keeps working when the header is renamed.
  if (tenant) headers.set("X-Tenant-Id", tenant);
  // Let the server tell two tabs apart, so "this tab reloaded the panel" can
  // cancel the previous answer without touching the other tab's.
  headers.set("X-Client-Id", CLIENT_ID);

  let response: Response;
  const send = async (): Promise<Response> => {
    try {
      return await fetch(path + buildQuery(params), { ...init, headers });
    } catch (err) {
      // A deliberate abort (a superseded query) must stay distinguishable from a
      // real network failure, so callers can ignore it instead of showing an
      // error banner.
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new ApiError(`Network error: ${(err as Error).message}`, 0);
    }
  };
  response = await send();
  // A token that is scoped to one tenant rejects any tenant named in the
  // header, and this browser persists that name in localStorage. A stale one —
  // say `default`, saved before the token was configured — would keep every
  // request 403 until storage is cleared by hand, with no way out from the UI.
  // The token already decides the tenant, so drop the header and ask again.
  if (response.status === 403 && tenant) {
    const refusal = await response.clone().text();
    if (refusal.includes("is scoped to tenant")) {
      notifyTenantReset();
      headers.delete("X-Tenant-Id");
      response = await send();
    }
  }
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      /* not JSON: keep the status line */
    }
    if (response.status === 401) {
      message = "unauthorized — set an API token with `lidlesseye.token` in localStorage";
    }
    throw new ApiError(message, response.status);
  }
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    return (await response.text()) as unknown as T;
  }
  return (await response.json()) as T;
}

/** Decode the newline-delimited `meta` + `nodes` stream into one payload. */
async function readFlamegraphStream(response: Response): Promise<FlamegraphPayload> {
  if (!response.body) {
    throw new ApiError("the server sent no body for the flamegraph stream", 0);
  }
  const payload: FlamegraphPayload = {
    names: [],
    levels: [],
    values: [],
    sample_counts: [],
    total: 0,
    unit: "",
    samples: 0,
    truncated: false,
  };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (line: string): void => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as {
      meta?: { total?: number; unit?: string; samples?: number; truncated?: boolean };
      nodes?: {
        names?: string[];
        levels?: number[];
        values?: number[];
        sample_counts?: number[];
      };
    };
    if (event.meta) {
      if (typeof event.meta.total === "number") payload.total = event.meta.total;
      if (typeof event.meta.unit === "string") payload.unit = event.meta.unit;
      if (typeof event.meta.samples === "number") payload.samples = event.meta.samples;
      payload.truncated = event.meta.truncated ?? false;
    }
    const nodes = event.nodes;
    if (!nodes) return;
    if (nodes.names) payload.names!.push(...nodes.names);
    if (nodes.levels) payload.levels.push(...nodes.levels);
    if (nodes.values) payload.values!.push(...nodes.values);
    if (nodes.sample_counts) payload.sample_counts!.push(...nodes.sample_counts);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      consume(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  consume(buffer);
  return payload;
}

async function streamFlamegraph(
  params: QueryParams,
  signal?: AbortSignal,
): Promise<FlamegraphPayload> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const tenant = getTenant();
  if (tenant) headers.set("X-Tenant-Id", tenant);
  headers.set("X-Client-Id", CLIENT_ID);
  const send = async (): Promise<Response> => {
    try {
      return await fetch(`/api/v1/flamegraph/stream${buildQuery(params)}`, {
        headers,
        signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new ApiError(`Network error: ${(err as Error).message}`, 0);
    }
  };
  let response = await send();
  // A tenant-scoped token rejects a stale X-Tenant-Id the same way the JSON
  // request path does; without the retry, wide-range flamegraphs failed with
  // 403 while the same window in a non-streamed view recovered.
  if (response.status === 403 && tenant) {
    const refusal = await response.clone().text();
    if (refusal.includes("is scoped to tenant")) {
      notifyTenantReset();
      headers.delete("X-Tenant-Id");
      response = await send();
    }
  }
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      /* not JSON: keep the status line */
    }
    if (response.status === 401) {
      message = "unauthorized — set an API token with `lidlesseye.token` in localStorage";
    }
    throw new ApiError(message, response.status);
  }
  return readFlamegraphStream(response);
}

// Every query accepts an optional AbortSignal. When the user switches view or
// moves the time window, the store aborts the previous controller so the
// browser drops the in-flight request and the server can interrupt its query.
export const api = {
  health: (signal?: AbortSignal) => request<unknown>("/api/v1/health", undefined, { signal }),
  version: (signal?: AbortSignal) => request<VersionPayload>("/api/v1/version", undefined, { signal }),
  stats: (signal?: AbortSignal) => request<StatsPayload>("/api/v1/stats", undefined, { signal }),
  agentDiagnostics: (signal?: AbortSignal) =>
    request<{ agents: AgentDiagnostics[] }>("/api/v1/debug/agents", undefined, { signal }),
  tenants: (signal?: AbortSignal) => request<TenantsPayload>("/api/v1/tenants", undefined, { signal }),

  profileTypes: (params?: QueryParams, signal?: AbortSignal) =>
    request<ProfileTypesPayload>("/api/v1/profile_types", params, { signal }),
  series: (params?: QueryParams, signal?: AbortSignal) =>
    request<SeriesPayload>("/api/v1/series", params, { signal }),
  labelNames: (params?: QueryParams, signal?: AbortSignal) =>
    request<LabelNamesPayload>("/api/v1/label-names", params, { signal }),
  labelValues: (name: string, params?: QueryParams, signal?: AbortSignal) =>
    request<LabelValuesPayload>(`/api/v1/label/${encodeURIComponent(name)}/values`, params, { signal }),

  // 50k nodes is the server-side ceiling (`QueryOptions::with_max_nodes`); the
  // canvas is happy with that, and it keeps the response in the low megabytes.
  // Past an hour the body is streamed instead of built as one string.
  flamegraph: (params: QueryParams, signal?: AbortSignal) => {
    const merged = { max_nodes: 50000, ...params };
    const span = spanMs(merged);
    if (span !== null && span > STREAM_MIN_SPAN_MS) {
      return streamFlamegraph(merged, signal);
    }
    return request<FlamegraphPayload>("/api/v1/flamegraph", merged, { signal });
  },
  diff: (params: QueryParams, signal?: AbortSignal) =>
    request<DiffPayload>("/api/v1/diff", { max_nodes: 50000, ...params }, { signal }),
  top: (params: QueryParams, signal?: AbortSignal) =>
    request<TopPayload>("/api/v1/top", { limit: 100, ...params }, { signal }),
  timeseries: (params: QueryParams, signal?: AbortSignal) =>
    request<TimeseriesPayload>("/api/v1/timeseries", { buckets: 90, ...params }, { signal }),

  // The map follows the same from/until window as the flamegraph; profile_type
  // and selector are deliberately not sent, it is a network view.
  serviceMap: (params: QueryParams, signal?: AbortSignal) =>
    request<ServiceMapPayload>("/api/v1/servicemap", params, { signal }),
  // One node's own buckets, for the panel behind a click.
  serviceMapHistory: (params: QueryParams, signal?: AbortSignal) =>
    request<MapHistoryPayload>("/api/v1/servicemap/history", params, { signal }),
  // Whole-map request counts for the histogram brush above the map.
  serviceMapHistogram: (params: QueryParams, signal?: AbortSignal) =>
    request<MapHistogramPayload>("/api/v1/servicemap/histogram", params, { signal }),

  // Observed SQL statements: hot digests, recent observations and activity
  // buckets for the selected window.
  sql: (params: QueryParams, signal?: AbortSignal) =>
    request<SqlInsightsPayload>("/api/v1/sql", params, { signal }),

  // The numbers behind a native allocation figure: bytes, batches, sampling
  // interval, reader, and whether the workload is still switched on.
  memoryCoverage: (params: QueryParams, signal?: AbortSignal) =>
    request<MemoryCoveragePayload>("/api/v1/memory/coverage", params, { signal }),
  // Workloads whose runtime memory profiling is switched on. The map draws the
  // switch from this list and every agent polls the same answer, so what the
  // panel shows is what the agents are doing.
  profilingDirectives: (signal?: AbortSignal) =>
    request<DirectivesPayload>("/api/v1/profiling/directives", undefined, { signal }),
  capabilities: (signal?: AbortSignal) =>
    request<CapabilityPayload>("/api/v1/capabilities", undefined, { signal }),
  memoryProcesses: (
    params: { workload: string; limit?: string },
    signal?: AbortSignal,
  ) =>
    request<MemoryProcessPayload>(
      `/api/v1/memory/processes?workload=${encodeURIComponent(params.workload)}${
        params.limit ? `&limit=${params.limit}` : ""
      }`,
      undefined,
      { signal },
    ),
  setProfilingDirective: (
    workload: string,
    enabled: boolean,
    kind: "go_heap" = "go_heap",
    signal?: AbortSignal,
  ) =>
    request<DirectivesPayload>("/api/v1/profiling/directives", undefined, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workload, enabled, kind }),
      signal,
    }),
};
