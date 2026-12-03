// Canonical topology model.
//
// This is an application-level projection of the DuckDB-backed `/api/v1`
// payloads. It does not replace the wire types and it never renames a backend
// field: every canonical node keeps the original identifier that produced it,
// and every edge keeps the original directed rows it was built from.
//
// The renderer must treat this model (not its own scene graph) as the source of
// truth for identity, hierarchy and metrics.

export type EntityType =
  | "cluster"
  | "namespace"
  | "workload"
  | "pod"
  | "container"
  | "external_host"
  | "service"
  | "unknown";

export type RelationshipType =
  | "OWNS"
  | "CONTAINS"
  | "CALLS"
  | "EXTERNAL_CALL"
  | "RUNS_ON"
  | "UNKNOWN";

/** What a node's health means, and how it was derived. */
export type HealthState = "healthy" | "degraded" | "unknown" | "external";

export interface NodeMetrics {
  connections?: number;
  retransmits?: number;
  rxBytes?: number;
  txBytes?: number;
  cpuNs?: number;
  /** Replica gauges, available on workloads only. */
  pods?: number;
  ready?: number;
}

export interface EdgeMetrics {
  connections?: number;
  retransmits?: number;
  txBytes?: number;
  rxBytes?: number;
  /** Mean RTT of connections that closed in the window; null when none did. */
  rttUs?: number | null;
  rttSamples?: number;
}

export interface TopologyNode {
  id: string;
  type: EntityType;
  /** Identifier in the backend (`ns/name`, external id, pod uid, ...). */
  originalId: string;
  /** `workload` / `service` / `external` as the payload spells them. */
  originalType?: string;
  parentId?: string;
  namespace?: string;
  name: string;
  metadata: Record<string, unknown>;
  health: HealthState;
  metrics?: NodeMetrics;
  firstSeen?: number;
  lastSeen?: number;
  /** True when identity is inferred (e.g. containers under a workload whose
   *  replica list the agent did not report). Never used to imply a pod. */
  unresolved?: boolean;
}

export interface TopologyEdge {
  id: string;
  sourceId: string;
  targetId: string;
  type: RelationshipType;
  /** Canonical edge ids this row was aggregated from, for provenance. */
  originalIds: string[];
  protocol?: string;
  metrics?: EdgeMetrics;
  active?: boolean;
  lastSeen?: number;
  metadata?: {
    host?: string;
    sql?: string;
    clientContainer?: string;
    serverContainer?: string;
    clientPod?: string;
    serverPod?: string;
    /** A side (or both) could not be resolved to a pod/container. */
    unresolved?: boolean;
  };
}

export interface CanonicalTopology {
  nodes: Map<string, TopologyNode>;
  edges: Map<string, TopologyEdge>;
  childrenByParent: Map<string, Set<string>>;
  outgoingByNode: Map<string, Set<string>>;
  incomingByNode: Map<string, Set<string>>;
  /** Increments on every structural or metric change. */
  version: number;
  window?: { fromNs: number; untilNs: number };
  /** True when the backend clipped the node list at `MAX_NODES`. */
  truncated?: boolean;
  /** Canonical ids of ClusterIP services that could not be folded into a
   *  same-named workload. The main view renders them as unresolved endpoints. */
  unresolvedServices: Set<string>;
  /** Wire-to-canonical lookup built by {@link buildTopology}; lets a refresh
   *  with the same structure update metrics without rebuilding the graph. */
  index?: WireIndex;
}

export interface WireIndex {
  /** Wire node id (namespace/name) → canonical node id. */
  nodes: Map<string, string>;
  /** Wire edge key → canonical edge id. */
  edges: Map<string, string>;
  /** Canonical node id → structural shape (replica ids, containers, gauges). */
  shape: Map<string, string>;
}

export interface TopologyUpdate {
  structural: {
    addedNodes: string[];
    removedNodes: string[];
    addedEdges: string[];
    removedEdges: string[];
    reparented: string[];
  };
  metric: {
    nodes: string[];
    edges: string[];
  };
  version: number;
}

export function emptyTopology(version = 0): CanonicalTopology {
  return {
    nodes: new Map(),
    edges: new Map(),
    childrenByParent: new Map(),
    outgoingByNode: new Map(),
    incomingByNode: new Map(),
    version,
    unresolvedServices: new Set(),
  };
}

export function uniqueId(parts: readonly (string | number | null | undefined)[]): string {
  return parts
    .map((part) => (part == null ? "" : String(part)))
    .join("\u0001");
}
