import { expect, it } from "vitest";
import { timeDomain, timeTickLabel, timeTicks, usesHours } from "./time-axis";

it.each([
  [0, 0, 1, "0:00"],
  [0.75, 0, 1, "0:00"],
  [4, 1, 5, "0:04"],
  [60, 15, 5, "1:00"],
  [900, 300, 4, "15:00"],
  [1800, 600, 4, "30:00"],
  [3540, 600, 6, "50:00"],
  [3600, 900, 5, "1:00"],
  [4500, 900, 6, "1:15"],
  [4507.25, 900, 6, "1:15"],
  [28800, 7200, 5, "8:00"],
  [108000, 21600, 6, "30:00"],
])("places uniform ticks inside %s seconds", (duration, step, count, last) => {
  const domain = timeDomain([duration, duration]);
  const ticks = timeTicks(domain);
  expect(domain).toEqual({ min: 0, max: duration });
  expect(ticks).toEqual(Array.from({ length: count }, (_, index) => index * step));
  const labels = ticks.map((tick) => timeTickLabel(tick, usesHours(domain)));
  expect(new Set(labels).size).toBe(count);
  expect(labels.at(-1)).toBe(last);
});

it("uses the available space and keeps observations outside the nominal range", () => {
  const domain = timeDomain([Number.NaN, -30.5, 177.25, 180]);
  expect(domain).toEqual({ min: -30.5, max: 180 });
  expect(
    timeTicks(domain, [{ left: 20, width: 120, containerWidth: 150, labelWidth: 55 }]),
  ).toEqual([0, 120]);
  expect(timeTicks(domain, [{ left: 20, width: 40, containerWidth: 70, labelWidth: 55 }])).toEqual([
    0,
  ]);
  expect(timeTickLabel(-15, false)).toBe("−0:15");
  expect(timeDomain([])).toEqual({ min: 0, max: 0 });
});
