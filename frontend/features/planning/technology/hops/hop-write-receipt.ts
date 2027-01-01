import { samePassportValue } from "../../../hops/hop-passport";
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
  selectedRange?: ScenarioRange;
  acknowledged?: { revision: number; plan: Plan | undefined };
  inFlight: boolean;
};

export type HopWriteRef = ShallowRef<HopWriteReceipt | undefined>;

type Batch = Commands["brewery/batches/get"]["result"];
type ScenarioRange = NonNullable<
  NonNullable<HopWriteReceipt["calculation"]>["scenario_ranges"]
>["current"];

function acceptedRange(range: ScenarioRange | undefined) {
  if (!range) return;
  const { bounds, coverage, reason } = range;
  return {
    ...(bounds && { lower_ibu: bounds.lower_ibu, upper_ibu: bounds.upper_ibu }),
    coverage,
    ...(reason !== undefined && { reason }),
  };
}
export function matchesHopWrite(snapshot: Batch, before: HopWriteReceipt) {
  const plan = snapshot.batch.hop_plan;
  const ack = before?.acknowledged;
  return (
    snapshot.revision > before.revision &&
    (!ack || samePassportValue(plan, ack.plan)) &&
    samePassportValue(plan?.additions, before.additions) &&
    (before.calculation
      ? plan?.forecast?.baseline_ibu === before.calculation.current.ibu_42 &&
        plan?.forecast?.model_version === before.calculation.model &&
        samePassportValue(
          plan?.forecast?.range,
          acceptedRange(before.selectedRange ?? before.calculation.scenario_ranges?.current),
        ) &&
        plan?.target_ibu === before.calculation.target.ibu_42
      : !plan?.forecast) &&
    (before.basis === undefined || samePassportValue(plan?.basis, before.basis)) &&
    (before.packages === undefined
      ? Boolean(ack) || before.additions.every((addition) => !addition.package_id)
      : samePassportValue(plan?.packages, before.packages))
  );
}
