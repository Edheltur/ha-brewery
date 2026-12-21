import { describe, expect, it } from "vitest";
import { relativeSeconds } from "../../shared/formatting/date-time-format";
import { boilTimeline, coolingPoints } from "./report-timeline";

const stage = { entered_at: "2026-12-09T10:00:00+05:00", elapsed_seconds: 600 };
const condition = (occurred_at: string, power_w: number, lid_open: boolean) => ({
  occurred_at,
  power_w,
  lid_open,
});

describe("boil history", () => {
  it("keeps an unobserved prefix and extends the last setting only to the stage boundary", () => {
    const result = boilTimeline(stage, [
      condition("2026-12-09T05:01:00Z", 1500, false),
      condition("2026-12-09T05:04:00Z", 0, true),
    ]);
    expect(result.power).toEqual([
      { x: 0, y: null },
      { x: 60, y: 1500 },
      { x: 240, y: 0 },
      { x: 600, y: 0 },
    ]);
    expect(result.lid).toEqual([
      { from: 0, to: 60, open: null },
      { from: 60, to: 240, open: false },
      { from: 240, to: 600, open: true },
    ]);
    expect(result.records.map(({ x }) => x)).toEqual([60, 240]);
  });

  it("keeps simultaneous records without inventing a positive-length interval", () => {
    const result = boilTimeline(stage, [
      condition("2026-12-09T05:01:00Z", 1500, false),
      condition("2026-12-09T10:01:00+05:00", 1800, true),
    ]);
    expect(result.records.map(({ power_w }) => power_w)).toEqual([1500, 1800]);
    expect(result.power).toEqual([
      { x: 0, y: null },
      { x: 60, y: 1800 },
      { x: 600, y: 1800 },
    ]);
    expect(result.lid).toEqual([
      { from: 0, to: 60, open: null },
      { from: 60, to: 600, open: true },
    ]);
  });

  it("does not assume any setting with no records or extend a boundary record", () => {
    expect(boilTimeline(stage, [])).toEqual({ records: [], power: [], lid: [] });
    const result = boilTimeline(stage, [condition("2026-12-09T05:10:00Z", 0, true)]);
    expect(result.power).toEqual([
      { x: 0, y: null },
      { x: 600, y: 0 },
    ]);
    expect(result.lid).toEqual([{ from: 0, to: 600, open: null }]);
  });
});

describe("cooling observations", () => {
  it("preserves measured reversals, coincident times and absence of extrapolation", () => {
    expect(
      coolingPoints(stage.entered_at, [
        { occurred_at: "2026-12-09T05:00:10Z", temperature_c: 87 },
        { occurred_at: "2026-12-09T05:01:00Z", temperature_c: 25 },
        { occurred_at: "2026-12-09T10:01:00+05:00", temperature_c: 24 },
        { occurred_at: "2026-12-09T05:04:00Z", temperature_c: 26 },
      ]),
    ).toEqual([
      { x: 10, y: 87 },
      { x: 60, y: 25 },
      { x: 60, y: 24 },
      { x: 240, y: 26 },
    ]);
    expect(coolingPoints(stage.entered_at, [])).toEqual([]);
  });

  it("does not merge distinct microsecond observations", () => {
    expect(relativeSeconds("2026-12-09T05:00:00.123456Z", "2026-12-09T10:00:00.123457+05:00")).toBe(
      0.000001,
    );
  });
});
