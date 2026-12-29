import { createCalendarDateFormatter } from "../../shared/formatting/date-time-format";

const maxFilenameBytes = 200;
const encoder = new TextEncoder();
const unsafeCharacters = /[\\<>:"/|?*\p{Cc}]/gu;
const reservedStem = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*(?:\.|$)/i;

function calendarDate(start: string | undefined, timeZone: string): string | undefined {
  // A timestamp without an offset would be interpreted in the browser's zone.
  if (!start || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(start)) return undefined;
  const instant = Date.parse(start);
  if (!Number.isFinite(instant)) return undefined;

  const date = createCalendarDateFormatter(timeZone).format(instant);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

export function beerJsonFilename(name: string, start: string | undefined, timeZone: string) {
  const date = calendarDate(start, timeZone);
  const suffix = date ? ` — ${date}.json` : ".json";
  const clean = name
    .replace(unsafeCharacters, "_")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  // Leave room for a prefix if truncation exposes a reserved device name.
  let bytesLeft = maxFilenameBytes - encoder.encode(suffix).length - 1;
  let prefix = "";
  for (const character of clean) {
    bytesLeft -= encoder.encode(character).length;
    if (bytesLeft < 0) break;
    prefix += character;
  }
  const stem = prefix.replace(/[.\s]+$/gu, "") || "BeerJSON";
  return `${reservedStem.test(stem) ? "_" : ""}${stem}${suffix}`;
}
