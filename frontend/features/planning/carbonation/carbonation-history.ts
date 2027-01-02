import type { HomeAssistant } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";

type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
export type FinalQuantity = "pressure_bar" | "temperature_c";

export function correctedFinalValue(session: Session, key: FinalQuantity) {
  const execution = session.process_execution;
  const value = session.final_measurements?.[key];
  if (execution && value !== execution.entries.at(-1)?.final_fact?.[key]) return value;
}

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
  now = Date.now(),
) {
  const start = Date.parse(assignment.started_at);
  const cutoff = assignment.ended_at ?? sessionEnd;
  const end = cutoff === undefined ? now : Date.parse(cutoff);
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

export function gravityWindow(
  session: Session,
  fermentation: { start: number | null; end: number | null },
  now: number,
) {
  if (!session.started_at || fermentation.start == null) return;
  const start = Math.max(Date.parse(session.started_at), fermentation.start * 1000);
  const end = Math.min(
    session.ended_at ? Date.parse(session.ended_at) : now,
    fermentation.end == null ? now : fermentation.end * 1000,
    now,
  );
  if (start < end) return { start, end };
}

function sg(value: unknown) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && number >= 0.8 && number <= 1.5 ? number : null;
}

export async function recordedGravity(
  hass: HomeAssistant,
  id: string,
  { start, end }: { start: number; end: number },
  authorized: () => Promise<boolean>,
  current = () => true,
) {
  const empty = { raw: [], hourly: [] };
  const window = {
    start_time: new Date(start).toISOString(),
    end_time: new Date(end).toISOString(),
  };
  try {
    if (!(await authorized()) || !current()) return empty;
    // History and statistics have different ACLs. A history denial also rules out aggregates.
    const history = await hass.callWS<Record<string, HistoryState[]>>({
      type: "history/history_during_period",
      ...window,
      entity_ids: [id],
      include_start_time_state: false,
      significant_changes_only: false,
      minimal_response: false,
    });
    if (!current()) return empty;
    const raw: Point[] = [];
    for (const state of history[id] ?? []) {
      const timestamp = state.lu ?? state.lc;
      const x =
        timestamp === undefined
          ? Date.parse(state.last_updated ?? state.last_changed ?? "")
          : timestamp * 1000;
      const unit = state.attributes?.unit_of_measurement ?? state.a?.unit_of_measurement;
      const y = unit === undefined || unit === "SG" ? sg(state.state ?? state.s) : null;
      if (x >= start && x < end && y !== null) raw.push({ x, y });
    }
    const rawStart = raw.reduce((first, point) => Math.min(first, point.x), end);
    const hourly: Point[] = [];
    if (!(await authorized()) || !current()) return empty;
    try {
      const aggregates = await hass.callWS<Record<string, Statistic[]>>({
        type: "recorder/statistics_during_period",
        ...window,
        statistic_ids: [id],
        period: "hour",
        types: ["mean"],
      });
      let previousEnd = start;
      for (const bucket of [...(aggregates[id] ?? [])].sort((a, b) => a.start - b.start)) {
        const y = sg(bucket.mean);
        if (
          y === null ||
          bucket.end - bucket.start !== 3_600_000 ||
          bucket.start < previousEnd ||
          bucket.end > rawStart
        )
          continue;
        hourly.push({ x: bucket.start, y });
        previousEnd = bucket.end;
      }
    } catch {
      // Recorder can provide raw history without long-term statistics.
    }
    return (await authorized()) && current() ? { raw, hourly } : empty;
  } catch {
    return empty;
  }
}
