import { describe, expect, it } from "vitest";
import type { JournalEntry, JournalStage } from "../brew-display";
import { chemistryEvents, chemistryLine, chemistryObservations } from "./report-chemistry";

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

describe("journal correlation", () => {
  const start = "2026-12-09T05:00:00Z";
  const time = "2026-12-09T05:00:10Z";
  function row(entry: JournalEntry["entry"]): JournalEntry {
    return { entry, form: { schema: [], data: {} }, can_delete: true };
  }
  const acid = row({
    type: "ingredient_added",
    ingredient_kind: "acid",
    ingredient: "citric_acid",
    amount: { value: 200, unit: "mg" },
    id: "acid",
    stage: "mashing",
    occurred_at: time,
  });
  const malt = row({
    type: "ingredient_added",
    ingredient_kind: "malt",
    recipe_addition_index: 0,
    id: "malt",
    stage: "mashing",
    occurred_at: time,
  });
  const first = row({
    type: "measurement",
    metric: "density",
    value: { value: 10, unit: "brix" },
    temperature: { value: 20, unit: "C" },
    instrument: "refractometer",
    id: "first",
    stage: "mashing",
    occurred_at: time,
  });
  const second = row({
    type: "measurement",
    metric: "density",
    value: { value: 11, unit: "plato" },
    temperature: { value: 20, unit: "C" },
    instrument: "hydrometer",
    id: "second",
    stage: "mashing",
    occurred_at: "2026-12-09T10:00:10+05:00",
  });
  const journal: JournalStage[] = [
    {
      stage: "mashing",
      entered_at: start,
      duration_seconds: 20,
      entries: [first, acid, malt, second],
    },
  ];

  it("correlates distinct readings at an equal instant in journal order", () => {
    const observations = chemistryObservations(
      start,
      [
        { stage: "mashing", occurred_at: time, density: null },
        { stage: "mashing", occurred_at: time, density: { sg: 1.044, plato: 11 } },
      ],
      journal,
      "density",
    );
    expect(observations.map(({ row, x }) => [row?.entry.id, x])).toEqual([
      ["first", 10],
      ["second", 10],
    ]);
  });

  it("selects only the applicable change events for each metric", () => {
    expect(chemistryEvents(start, journal, "ph").map(({ row }) => row.entry.id)).toEqual(["acid"]);
    expect(chemistryEvents(start, journal, "density").map(({ row }) => row.entry.id)).toEqual([
      "malt",
    ]);
  });
});
