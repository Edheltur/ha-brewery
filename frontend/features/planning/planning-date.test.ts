import { expect, it } from "vitest";
import { planningTimestamp } from "./planning-date";

it.each([
  ["2026-01-03T08:30", "Asia/Kathmandu", "2026-01-03T08:30:00+05:45"],
  ["2026-07-03T08:30:01", "America/St_Johns", "2026-07-03T08:30:01-02:30"],
  ["2026-03-29T03:30", "Europe/Riga", undefined],
  ["2026-10-25T03:30", "Europe/Riga", undefined],
  ["2026-02-31T12:00", "Europe/Riga", undefined],
])("converts %s in %s into %s", (wallTime, zone, expected) => {
  expect(planningTimestamp(wallTime, zone)).toBe(expected);
});
