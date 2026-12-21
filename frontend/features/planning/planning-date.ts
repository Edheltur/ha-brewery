/** Resolve the wall time in Home Assistant's zone, independently of the phone's zone. */
export function planningTimestamp(value: string, timeZone: string | undefined) {
  if (!timeZone) return undefined;
  const local = value.length === 16 ? value + ":00" : value;
  const wall = Date.parse(local + "Z");
  if (!Number.isFinite(wall)) return undefined;
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const wallTime = (instant: number) => formatter.format(instant).replace(" ", "T");
  const day = 86_400_000;
  // Probe both sides of a clock change so overlaps and gaps are detected.
  const offsets = new Set(
    [wall - day, wall, wall + day].map((instant) => Date.parse(wallTime(instant) + "Z") - instant),
  );
  const matches = [...offsets].filter((offset) => wallTime(wall - offset) === local);
  if (matches.length !== 1) return undefined;
  const offset = matches[0]!;
  if (offset % 60_000) return new Date(wall - offset).toISOString();
  const minutes = Math.abs(offset) / 60_000;
  const two = (number: number) => String(number).padStart(2, "0");
  return local + (offset < 0 ? "-" : "+") + two(Math.floor(minutes / 60)) + ":" + two(minutes % 60);
}
