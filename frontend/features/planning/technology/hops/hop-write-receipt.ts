import type { ShallowRef } from "vue";
import type { Commands } from "../../../../websocket/models.jsonschema";

type Plan = Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"];

export type HopWriteReceipt = {
  additions: Plan["additions"];
  batchId: string;
  revision: number;
  basis?: Plan["basis"];
  packages?: Plan["packages"];
  calculation?: Commands["brewery/batches/preview_hop_calculation"]["result"];
  acknowledged?: { revision: number; plan: Plan | undefined };
  inFlight: boolean;
};

export type HopWriteRef = ShallowRef<HopWriteReceipt | undefined>;
