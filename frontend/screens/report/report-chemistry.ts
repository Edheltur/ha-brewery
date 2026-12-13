import type { BrewState } from "../../websocket/models.jsonschema";
import type { ChartPoint } from "../../charts/pchip";
import type { JournalEntry, JournalStage, journalDisplay } from "../brew-display";
import type { BrewReport } from "../use-brew-report";
import { relativeSeconds } from "./report-timeline";

type Metric = "ph" | "density";
type Observation = BrewReport["ph"][number] | BrewReport["density"][number];

export function chemistryObservations<T extends Observation>(
  origin: string,
  observations: readonly T[],
  journal: readonly JournalStage[],
  metric: Metric,
) {
  const rows = new Map<string, JournalEntry[]>();
  const key = (stage: string, occurredAt: string) =>
    JSON.stringify([stage, relativeSeconds(origin, occurredAt)]);
  for (const { entries } of journal) {
    for (const row of entries) {
      const entry = row.entry;
      const matches =
        entry.type === "sample"
          ? metric === "ph"
            ? entry.ph !== undefined
            : entry.hydrometer !== undefined || entry.refractometer !== undefined
          : entry.type === "measurement" && entry.metric === metric;
      if (!matches) continue;
      const id = key(entry.stage, entry.occurred_at);
      const bucket = rows.get(id) ?? [];
      bucket.push(row);
      rows.set(id, bucket);
    }
  }
  return observations.map((observation) => ({
    observation,
    x: relativeSeconds(origin, observation.occurred_at),
    row: rows.get(key(observation.stage, observation.occurred_at))?.shift(),
  }));
}

export function chemistryEvents(origin: string, journal: readonly JournalStage[], metric: Metric) {
  return journal.flatMap(({ entries }) =>
    entries.flatMap((row) => {
      const entry = row.entry;
      const changes =
        metric === "ph"
          ? entry.type === "ingredient_added" && entry.ingredient_kind === "acid"
          : entry.type === "top_up_water_added" ||
            (entry.type === "ingredient_added" && entry.ingredient_kind === "malt");
      return changes ? [{ x: relativeSeconds(origin, entry.occurred_at), row }] : [];
    }),
  );
}

/** Null coordinates are visual discontinuities, never additional observations. */
export function chemistryLine(points: readonly ChartPoint[], eventTimes: readonly number[]) {
  const result: ChartPoint[] = [];
  const events = [...eventTimes].sort((a, b) => a - b);
  let eventIndex = 0;
  let previous: ChartPoint | undefined;
  for (const point of points) {
    if (previous && previous.y !== null && point.y !== null) {
      while (eventIndex < events.length && events[eventIndex] < previous.x) eventIndex++;
      if (events[eventIndex] <= point.x || previous.x === point.x) {
        result.push({ x: previous.x + (point.x - previous.x) / 2, y: null });
      }
    }
    result.push(point);
    previous = point;
  }
  return result;
}

/** The backend decides applicability; its ordered observations identify the last end checkpoint. */
export function ogTarget(
  observations: ReturnType<typeof chemistryObservations<BrewReport["density"][number]>>,
  expected: BrewReport["extract"]["target_density"],
  final: BrewReport["extract"]["fermenters_estimate"]["density"],
  scale: "plato" | "sg",
) {
  if (!expected || !final) return [];
  // A non-null final density guarantees the last end reading is valid and not
  // invalidated by a later addition. Never identify it by numerical equality.
  const point = observations.findLast(
    ({ observation, row }) =>
      ((observation.stage === "transfer" && row?.entry.type === "sample") ||
        (observation.stage === "boil" && row?.entry.type === "measurement")) &&
      "checkpoint" in row.entry &&
      row.entry.checkpoint === "end",
  );
  return point?.observation.density ? [{ x: point.x, y: expected[scale], label: "OG" }] : [];
}

export function chemistryEventLabel(
  row: JournalEntry,
  display: Pick<ReturnType<typeof journalDisplay>, "label" | "facts">,
) {
  const facts = display.facts(row).filter(Boolean);
  return row.entry.type === "top_up_water_added"
    ? [display.label(row), ...facts].filter(Boolean).join(" · ")
    : facts.join(" · ") || display.label(row);
}

export function mashPhBand(
  origin: string,
  stages: BrewReport["stages"],
  target: BrewState["mash_ph_target"],
) {
  const mash = stages.find(({ stage }) => stage === "mashing");
  if (!mash || !target || mash.elapsed_seconds <= 0) return undefined;
  const start = relativeSeconds(origin, mash.entered_at);
  return { start, end: start + mash.elapsed_seconds, low: target.lower, high: target.upper };
}
