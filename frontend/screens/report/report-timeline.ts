import type { ChartPoint } from "../../charts/pchip";
import type { BrewReport } from "../use-brew-report";

export const reportStageColors: Record<string, string> = {
  preparation: "#8B949E",
  mash_water_heating: "#38BDF8",
  mashing: "#9474D4",
  lautering: "#359B80",
  pre_boil: "#3784DB",
  boil: "#D65C79",
  cooling: "#38BBD5",
  transfer: "#505866",
};

type Stage = Pick<BrewReport["stages"][number], "entered_at" | "elapsed_seconds">;
type BoilCondition = Pick<
  BrewReport["boil_conditions"][number],
  "occurred_at" | "power_w" | "lid_open"
>;
type Temperature = BrewReport["cooling"][number];

function submillisecond(value: string) {
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(value)?.[1];
  return Number((fraction ?? "").padEnd(6, "0").slice(3, 6)) || 0;
}

export function relativeSeconds(origin: string, occurredAt: string) {
  const milliseconds = Date.parse(occurredAt) - Date.parse(origin);
  return (milliseconds * 1000 + submillisecond(occurredAt) - submillisecond(origin)) / 1e6;
}

export function coolingPoints(enteredAt: string, readings: readonly Temperature[]): ChartPoint[] {
  return readings.map(({ occurred_at, temperature_c }) => ({
    x: relativeSeconds(enteredAt, occurred_at),
    y: temperature_c,
  }));
}

type LidInterval = { from: number; to: number; open: boolean | null };

export function boilTimeline(stage: Stage, conditions: readonly BoilCondition[]) {
  const records = conditions.map((condition) => ({
    ...condition,
    x: relativeSeconds(stage.entered_at, condition.occurred_at),
  }));
  // At a shared instant the last journal setting governs the subsequent interval.
  const changes = [...new Map(records.map((record) => [record.x, record])).values()];
  const power: ChartPoint[] = [];
  const lid: LidInterval[] = [];
  if (!changes.length) return { records, power, lid };

  const first = changes[0];
  if (first.x > 0) {
    power.push({ x: 0, y: null });
    lid.push({ from: 0, to: first.x, open: null });
  }
  for (const [index, change] of changes.entries()) {
    power.push({ x: change.x, y: change.power_w });
    const end = changes[index + 1]?.x ?? stage.elapsed_seconds;
    if (end > change.x) lid.push({ from: change.x, to: end, open: change.lid_open });
  }
  const last = changes[changes.length - 1];
  if (stage.elapsed_seconds > last.x) {
    power.push({ x: stage.elapsed_seconds, y: last.power_w });
  }
  return { records, power, lid };
}
