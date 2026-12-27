import type { HomeAssistant } from "../../websocket/home-assistant";

export function formatDateTime(
  timestamp: string,
  hass: Pick<HomeAssistant, "language" | "config" | "locale">,
  now = new Date(),
  timeZone = hass.config?.time_zone ?? "UTC",
): string | undefined {
  const instant = new Date(timestamp);
  if (!Number.isFinite(instant.getTime())) return undefined;

  const calendar = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  // Project each local calendar date onto UTC before subtracting, so DST cannot skew the count.
  const day = (date: Date) => Date.parse(calendar.format(date) + "T00:00:00Z");
  const nearby = Math.abs(day(instant) - day(now)) < 14 * 86_400_000;

  const timeFormat = hass.locale?.time_format;
  const hour12 =
    timeFormat === "system"
      ? new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12
      : timeFormat === "12"
        ? true
        : timeFormat === "24"
          ? false
          : undefined;

  return new Intl.DateTimeFormat(hass.language, {
    timeZone,
    weekday: nearby ? "long" : undefined,
    year: nearby ? undefined : "numeric",
    month: "long",
    day: "numeric",
    hour: hour12 === false ? "2-digit" : "numeric",
    minute: "2-digit",
    hourCycle: hour12 === undefined ? undefined : hour12 ? "h12" : "h23",
  }).format(instant);
}

export function createEventTimeFormatter(language: string, timeZone: string) {
  const clock = new Intl.DateTimeFormat(language, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (timestamp: string) => {
    const instant = Date.parse(timestamp);
    return Number.isFinite(instant) ? clock.format(instant) : undefined;
  };
}

function submillisecond(value: string) {
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(value)?.[1];
  return Number((fraction ?? "").padEnd(6, "0").slice(3, 6)) || 0;
}

export function relativeSeconds(origin: string, occurredAt: string) {
  const milliseconds = Date.parse(occurredAt) - Date.parse(origin);
  return (milliseconds * 1000 + submillisecond(occurredAt) - submillisecond(origin)) / 1e6;
}

/** ISO wall time in the selected Home Assistant zone, without a UTC offset. */
export function zonedWallTime(timestamp: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return format.format(new Date(timestamp)).replace(" ", "T");
}

/** Resolve explicit wall time in HA's zone. Reject gaps and ambiguous new input. */
export function instantFromWallTime(value: string, timeZone: string, previous?: string): string {
  const wall = value.length === 16 ? `${value}:00` : value;
  if (previous && zonedWallTime(previous, timeZone) === wall) return previous;
  const utc = Date.parse(`${wall}Z`);
  if (!Number.isFinite(utc)) throw new Error("Invalid wall time");
  const day = 86_400_000;
  const offsets = new Set(
    [-day, 0, day].map((delta) => {
      const probe = new Date(utc + delta).toISOString();
      return Date.parse(`${zonedWallTime(probe, timeZone)}Z`) - utc - delta;
    }),
  );
  const matches = [...offsets]
    .map((offset) => new Date(utc - offset).toISOString())
    .filter((candidate) => zonedWallTime(candidate, timeZone) === wall);
  if (matches.length !== 1) throw new Error("Ambiguous or nonexistent wall time");
  return matches[0]!;
}
