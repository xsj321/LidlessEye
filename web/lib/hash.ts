// The URL is the source of truth for a view.
//
// Every knob that changes what you see lives in the hash (`#/view?a=b`), so a
// pasted link reproduces the same screen. `?tenant=` in the query string is
// also honoured because that is the form people bookmark before opening the
// dashboard for the first time.

import { composeSelector, parseSelector } from "./selector";
import type { LabelFilter, View } from "./types";
import { VIEWS } from "./types";
import { resolveBaseline, resolveDomain, resolveWindow } from "./time";
import type { RangeMode, TimeState } from "./time";

export interface HashPatch {
  view?: View;
  type?: string;
  mode?: RangeMode;
  range?: string;
  domainFrom?: number;
  domainUntil?: number;
  fromNs?: number;
  untilNs?: number;
  baseFromNs?: number;
  baseUntilNs?: number;
  filters?: LabelFilter[];
  groupBy?: string;
  tenant?: string;
  /** Open service-map node, so a cross-view jump survives a reload. */
  node?: string;
}

export interface HashState extends TimeState {
  view: View;
  type: string;
  filters: LabelFilter[];
  groupBy: string;
  tenant: string;
  mapNode?: string;
}

/** True only for the app's own `#/view?…` URLs (anchors like `#main` are not state). */
export function isAppHash(hash: string): boolean {
  const raw = hash.replace(/^#\/?/, "");
  const [view] = raw.split("?");
  return VIEWS.includes(view as View);
}

export function parseHash(hash: string): HashPatch {
  const raw = hash.replace(/^#\/?/, "");
  const [view, query] = raw.split("?");
  // A plain fragment link (`#main`, `#section`) is not a dashboard state. It
  // used to parse into an all-empty patch whose `fromNs=0/untilNs=0` reset the
  // window and re-ran the whole query.
  if (!VIEWS.includes(view as View)) return {};
  const params = new URLSearchParams(query ?? "");
  const patch: HashPatch = {};

  patch.view = view as View;
  if (params.get("type")) patch.type = params.get("type") as string;

  const from = Number(params.get("from"));
  const until = Number(params.get("until"));
  const at = Number(params.get("at"));
  if (Number.isFinite(from) && Number.isFinite(until) && until > from) {
    patch.mode = "absolute";
    patch.domainFrom = from;
    patch.domainUntil = until;
  } else if (Number.isFinite(at) && at > 0) {
    // Instant ("Point in time") keeps its anchor in `domainUntil`; encode/decode
    // it as `at` so a reload or a shared link stays a snapshot instead of
    // silently becoming a live relative range ending now.
    patch.mode = "instant";
    patch.domainUntil = at;
    if (params.get("range")) patch.range = params.get("range") as string;
  } else if (params.get("range")) {
    patch.mode = "relative";
    patch.range = params.get("range") as string;
  }

  const wfrom = Number(params.get("wfrom"));
  const wuntil = Number(params.get("wuntil"));
  if (Number.isFinite(wfrom) && Number.isFinite(wuntil) && wuntil > wfrom) {
    patch.fromNs = wfrom;
    patch.untilNs = wuntil;
  } else {
    patch.fromNs = 0;
    patch.untilNs = 0;
  }

  const bfrom = Number(params.get("bwfrom"));
  const buntil = Number(params.get("bwuntil"));
  if (Number.isFinite(bfrom) && Number.isFinite(buntil) && buntil > bfrom) {
    patch.baseFromNs = bfrom;
    patch.baseUntilNs = buntil;
  } else {
    // Hash is the source of truth: a URL without a baseline must not inherit
    // the previous navigation's diff bracket.
    patch.baseFromNs = 0;
    patch.baseUntilNs = 0;
  }

  // Same for filters/grouping: an omitted selector means "no filters" on a
  // link, not "keep whatever this tab happened to have open".
  patch.filters = parseSelector(params.get("selector") ?? "");
  patch.groupBy = params.get("group_by") ?? "";
  if (params.has("tenant")) patch.tenant = params.get("tenant") as string;
  if (view === "servicemap") patch.node = params.get("node") ?? "";

  return patch;
}

/** `#/view?type=…` for the current state. */
export function buildHash(state: HashState): string {
  const params = new URLSearchParams();
  params.set("type", state.type);
  const domain = resolveDomain(state);
  if (state.mode === "absolute") {
    params.set("from", String(domain.from));
    params.set("until", String(domain.until));
  } else if (state.mode === "instant") {
    params.set("at", String(state.domainUntil));
    params.set("range", state.range);
  } else {
    params.set("range", state.range);
  }
  // Resolve the window against the same domain snapshot; resolving twice in
  // relative mode can straddle a millisecond and spuriously pin wfrom/wuntil.
  const win = resolveWindow(state, domain);
  const whole =
    Math.abs(win.from - domain.from) < 1e6 && Math.abs(win.until - domain.until) < 1e6;
  if (!whole) {
    params.set("wfrom", String(win.from));
    params.set("wuntil", String(win.until));
  }
  if (state.view === "compare") {
    const baseline = resolveBaseline(state, domain, win);
    params.set("bwfrom", String(baseline.from));
    params.set("bwuntil", String(baseline.until));
  }
  const selector = composeSelector(state.filters);
  if (selector) params.set("selector", selector);
  if (state.groupBy) params.set("group_by", state.groupBy);
  if (state.tenant) params.set("tenant", state.tenant);
  if (state.view === "servicemap" && state.mapNode) params.set("node", state.mapNode);
  return `#/${state.view}?${params.toString()}`;
}

/** Replace the URL without adding a history entry (the view state owns it). */
export function syncHash(state: HashState): void {
  const next = buildHash(state);
  if (window.location.hash !== next) history.replaceState(null, "", next);
}
