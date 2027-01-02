import type { HomeAssistant } from "../../websocket/home-assistant";

export function createCalendarDateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

export function resolveHourCycle(timeFormat: NonNullable<HomeAssistant["locale"]>["time_format"]) {
  if (timeFormat === "system") {
    return new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12
      ? "h12"
      : "h23";
  }
  if (timeFormat === "12") return "h12";
  if (timeFormat === "24") return "h23";
  return undefined;
}

export function formatDateTime(
  timestamp: string,
  hass: Pick<HomeAssistant, "language" | "config"> & {
    locale?: { time_format?: NonNullable<HomeAssistant["locale"]>["time_format"] };
  },
  now = new Date(),
  timeZone = hass.config?.time_zone ?? "UTC",
  style: "default" | "compact" | "time" = "default",
  rangeEnd?: string,
): string | undefined {
  const instant = new Date(timestamp);
  if (!Number.isFinite(instant.getTime())) return undefined;

  const calendar = createCalendarDateFormatter(timeZone);
  // Project each local calendar date onto UTC before subtracting, so DST cannot skew the count.
  const day = (date: Date) => Date.parse(calendar.format(date) + "T00:00:00Z");
  const nearby = Math.abs(day(instant) - day(now)) < 14 * 86_400_000;

  const hourCycle = resolveHourCycle(hass.locale?.time_format);

  const end = rangeEnd ? new Date(rangeEnd) : undefined;
  const differentDay = end !== undefined && day(instant) !== day(end);
  const differentYear =
    differentDay && calendar.format(instant).slice(0, 4) !== calendar.format(end).slice(0, 4);
  const formatter = new Intl.DateTimeFormat(hass.language, {
    timeZone,
    weekday: style === "default" && nearby && !differentDay ? "long" : undefined,
    year:
      style === "compact" || (style === "default" && (!nearby || differentYear))
        ? "numeric"
        : undefined,
    month: style === "time" ? undefined : style === "compact" ? "short" : "long",
    day: style === "time" ? undefined : "numeric",
    hour: hourCycle === "h23" ? "2-digit" : "numeric",
    minute: "2-digit",
    hourCycle,
  });
  if (!end) return formatter.format(instant);
  return differentDay || end < instant
    ? `${formatter.format(instant)} — ${formatter.format(end)}`
    : formatter.formatRange(instant, end);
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
