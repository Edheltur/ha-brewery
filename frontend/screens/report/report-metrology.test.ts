import { expect, it } from "vitest";
import { metrologyXAxis, pairedCoordinates } from "./report-metrology";

it.each([12.123456, 12.345678, 12.567891])(
  "plots the unrounded corrected readings at %s °P",
  (opticalPlato) => {
    const hydrometer = 12.345678;
    const coordinates = pairedCoordinates(
      {
        hydrometer_entry_id: "hydrometer",
        refractometer_entry_id: "optical",
        hydrometer_plato: hydrometer,
        refractometer_brix_before_wcf: opticalPlato * 1.04,
        wcf: (opticalPlato * 1.04) / hydrometer,
        sg_difference: 0,
      },
      1.04,
    );
    expect(coordinates.refractometer).toBeCloseTo(opticalPlato, 12);
    expect(coordinates.x).toBeCloseTo((hydrometer + opticalPlato) / 2, 12);
    expect(coordinates.y).toBeCloseTo(opticalPlato - hydrometer, 12);
  },
);

it.each([[5.199], [13.043, 13.05], [5.199, 13.043]])(
  "sets distinct decimal ticks around the original coordinates",
  (...points) => {
    const { min, max, stepSize } = metrologyXAxis(points);
    expect(min).toBeLessThanOrEqual(Math.min(...points));
    expect(max).toBeGreaterThanOrEqual(Math.max(...points));
    const intervals = Math.round((max - min) / stepSize);
    expect(intervals).toBeGreaterThan(0);
    expect(intervals).toBeLessThanOrEqual(4);
    const labels = Array.from({ length: intervals + 1 }, (_, index) =>
      (min + index * stepSize).toFixed(1),
    );
    expect(new Set(labels).size).toBe(labels.length);
  },
);
