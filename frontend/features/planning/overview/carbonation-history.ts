import type { HomeAssistant } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Interval = NonNullable<Session["temperature_assignments"]>[number];
type HistoryState = {
  state?: string;
  last_changed?: string;
  last_updated?: string;
  s?: string;
  lu?: number;
  lc?: number;
  attributes?: { unit_of_measurement?: string };
  a?: { unit_of_measurement?: string };
};
type Statistic = { start: number; end: number; mean?: number | null };
export type Point = { x: number; y: number | null };

export function degreesC(value: number, unit: string | undefined) {
  if (!Number.isFinite(value)) return undefined;
  if (unit === "°C" || unit === "C") return value;
  if (unit === "°F" || unit === "F") return ((value - 32) * 5) / 9;
  return undefined;
}

export async function assignedTemperature(
  hass: HomeAssistant,
  assignment: Interval,
  sessionEnd: string | undefined,
) {
  const start = Date.parse(assignment.started_at);
  const end = Date.parse(assignment.ended_at ?? sessionEnd ?? new Date().toISOString());
  if (end <= start) return { raw: [], hourly: [] };
  const id = assignment.source_id;
  const window = { start_time: assignment.started_at, end_time: new Date(end).toISOString() };
  const [detail, aggregates] = await Promise.allSettled([
    hass.callWS<Record<string, HistoryState[]>>({
      type: "history/history_during_period",
      ...window,
      entity_ids: [id],
      include_start_time_state: false,
      significant_changes_only: false,
      minimal_response: false,
    }),
    hass.callWS<Record<string, Statistic[]>>({
      type: "recorder/statistics_during_period",
      ...window,
      statistic_ids: [id],
      period: "hour",
      types: ["mean"],
      units: { temperature: "°C" },
    }),
  ]);
  let unit = hass.states?.[id]?.attributes?.unit_of_measurement;
  const raw: Point[] = [];
  if (detail.status === "fulfilled") {
    for (const state of detail.value[id] ?? []) {
      unit = state.attributes?.unit_of_measurement ?? state.a?.unit_of_measurement ?? unit;
      const at = state.lu ?? state.lc;
      const x =
        at !== undefined ? at * 1000 : Date.parse(state.last_updated ?? state.last_changed ?? "");
      if (!(x >= start && x < end)) continue;
      raw.push({ x, y: degreesC(Number(state.state ?? state.s), unit) ?? null });
    }
  }
  const rawStart = raw.find((point) => point.y !== null)?.x ?? end;
  const hourly: Point[] = [];
  if (aggregates.status === "fulfilled") {
    for (const statistic of aggregates.value[id] ?? []) {
      if (statistic.start < start || statistic.end > rawStart || statistic.end > end) continue;
      hourly.push({ x: statistic.start, y: statistic.mean ?? null });
    }
  }
  return { raw, hourly };
}
