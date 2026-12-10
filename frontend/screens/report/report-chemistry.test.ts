import { describe, expect, it } from "vitest";
import { chemistryLine } from "./report-chemistry";

describe("chemistry chart discontinuities", () => {
  const points = [
    { x: 0, y: 5 },
    { x: 10, y: 4 },
    { x: 20, y: 4.5 },
    { x: 30, y: 4.3 },
  ];

  it("does not connect samples across a known change or invent intermediate values", () => {
    expect(chemistryLine(points, [15])).toEqual([
      points[0],
      points[1],
      { x: 15, y: null },
      points[2],
      points[3],
    ]);
    expect(chemistryLine(points, [])).toEqual(points);
  });

  it("treats an event at the same time as a reading conservatively on both sides", () => {
    expect(chemistryLine(points, [10])).toEqual([
      points[0],
      { x: 5, y: null },
      points[1],
      { x: 15, y: null },
      points[2],
      points[3],
    ]);
  });

  it("preserves invalid and simultaneous measurements without drawing a continuous segment", () => {
    const simultaneous = [
      { x: 0, y: 5 },
      { x: 10, y: 4 },
      { x: 10, y: 4.1 },
      { x: 20, y: null },
      { x: 30, y: 4.3 },
    ];
    expect(chemistryLine(simultaneous, [])).toEqual([
      simultaneous[0],
      simultaneous[1],
      { x: 10, y: null },
      simultaneous[2],
      simultaneous[3],
      simultaneous[4],
    ]);
    expect(chemistryLine([], [0])).toEqual([]);
  });
});
