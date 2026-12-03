// Small owner of the canonical topology.
//
// Components never re-derive identity from payload arrays: they call `apply`
// with the latest `/api/v1/servicemap` response and receive the diff. This is
// the seam where an incremental renderer will subscribe in phase 5.

import type { ServiceMapPayload } from "../types";
import { buildTopology } from "./adapter";
import { diffTopology } from "./diff";
import { applyWireMetrics } from "./metrics";
import {
  emptyTopology,
  type CanonicalTopology,
  type TopologyUpdate,
} from "./types";

export class TopologyStore {
  private topology: CanonicalTopology = emptyTopology();
  private lastUpdate: TopologyUpdate | null = null;

  get current(): CanonicalTopology {
    return this.topology;
  }

  get update(): TopologyUpdate | null {
    return this.lastUpdate;
  }

  apply(payload: ServiceMapPayload): CanonicalTopology {
    const fast = this.topology.index ? applyWireMetrics(this.topology, payload) : null;
    if (fast) {
      this.topology = fast.topology;
      this.lastUpdate = fast.update;
      return fast.topology;
    }
    const next = buildTopology(payload, this.topology.version + 1);
    this.lastUpdate = diffTopology(this.topology, next);
    this.topology = next;
    return next;
  }

  reset(): void {
    this.topology = emptyTopology(this.topology.version + 1);
    this.lastUpdate = null;
  }
}
