import { describe, expect, it } from "vitest";
import { samplePchip } from "./pchip";

describe("visual PCHIP", () => {
  it("uses the interval-weighted derivatives with irregular timestamps", () => {
    const points = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 3, y: 2 },
    ];
    const curve = samplePchip(points);
    expect(curve.find(({ x }) => x === 0.5)?.y).toBeCloseTo(0.5 + (7 / 6 - 9 / 13) / 8, 12);
    expect(curve.filter(({ x }) => x === 0 || x === 1 || x === 3)).toEqual(points);
    expect(curve.every((point, index) => !index || point.y! >= curve[index - 1].y!)).toBe(true);
  });

  it("preserves recorded reversals and flat intervals without overshoot", () => {
    const curve = samplePchip([
      { x: 0, y: 7 },
      { x: 1, y: 3 },
      { x: 4, y: 5 },
      { x: 6, y: 5 },
    ]);
    expect(curve.find(({ x }) => x === 1)?.y).toBe(3);
    expect(curve.every(({ y }) => y !== null && y >= 3 && y <= 7)).toBe(true);
    expect(curve.filter(({ x }) => x >= 4).every(({ y }) => y === 5)).toBe(true);
  });

  it("breaks at missing or ambiguous samples and leaves short segments straight", () => {
    const points = [
      { x: 0, y: 5 },
      { x: 1, y: 4 },
      { x: 2, y: 3 },
      { x: 2, y: 2 },
      { x: 3, y: 2 },
      { x: 4, y: null },
      { x: 5, y: 1 },
    ];
    expect(samplePchip(points)).toEqual(
      points.map((point) => (point.x === 2 ? { ...point, y: null } : point)),
    );
    expect(points.filter(({ x }) => x === 2).map(({ y }) => y)).toEqual([3, 2]);
  });
});
