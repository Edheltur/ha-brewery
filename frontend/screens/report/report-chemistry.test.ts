import { describe, expect, it } from "vitest";
import { createBreweryLocalization } from "../../localization";
import { journalDisplay, type JournalEntry, type JournalStage } from "../brew-display";
import {
  chemistryEventLabel,
  chemistryEvents,
  chemistryLine,
  chemistryObservations,
  mashPhBand,
  ogTarget,
} from "./report-chemistry";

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

describe("final gravity annotation", () => {
  const origin = "2026-12-09T05:00:00Z";
  const firstTime = "2026-12-09T05:01:00Z";
  const lastTime = "2026-12-09T05:03:00Z";
  const measured = { sg: 1.044, plato: 11 };
  const expected = { sg: 1.05, plato: 12.4 };
  const row = (entry: JournalEntry["entry"]): JournalEntry => ({
    entry,
    form: { schema: [], data: {} },
    can_delete: true,
  });
  const reading = (id: string, occurred_at: string) =>
    row({
      type: "measurement",
      metric: "density",
      checkpoint: "end",
      value: { value: 11, unit: "plato" },
      temperature: { value: 20, unit: "C" },
      instrument: "hydrometer",
      id,
      stage: "transfer",
      occurred_at,
    });
  const topUp = row({
    type: "top_up_water_added",
    id: "water",
    stage: "transfer",
    occurred_at: "2026-12-09T05:02:00Z",
    volume: { volume: { value: 2, unit: "l" }, temperature: { value: 20, unit: "C" } },
  });

  it.each([false, true])(
    "uses the last equal end reading with top-up=%s on both scales",
    (diluted) => {
      const journal: JournalStage[] = [
        {
          stage: "transfer",
          entered_at: origin,
          duration_seconds: 240,
          entries: [
            reading("first", firstTime),
            ...(diluted ? [topUp] : []),
            reading("last", lastTime),
          ],
        },
      ];
      const observations = chemistryObservations(
        origin,
        [
          { stage: "transfer", occurred_at: firstTime, density: measured },
          { stage: "transfer", occurred_at: lastTime, density: measured },
        ],
        journal,
        "density",
      );
      expect(ogTarget(observations, expected, measured, "plato")).toEqual([
        { x: 180, y: 12.4, label: "OG" },
      ]);
      expect(ogTarget(observations, expected, measured, "sg")).toEqual([
        { x: 180, y: 1.05, label: "OG" },
      ]);
      expect(ogTarget(observations, expected, null, "sg")).toEqual([]);
      expect(ogTarget(observations, null, measured, "sg")).toEqual([]);
    },
  );

  it.each([
    ["en", "Water top-up", "2 L"],
    ["ru", "Долив воды", "2 л"],
  ])("labels water changes in %s with their actual facts", async (language, label, volume) => {
    const { state, setLocale } = createBreweryLocalization();
    await setLocale(language);
    const display = journalDisplay(
      state.get(),
      {
        language,
        callWS: async () => {
          throw new Error("Unexpected WebSocket call");
        },
      },
      "UTC",
    );
    const annotation = chemistryEventLabel(topUp, display);
    expect(annotation).toBe(`${label} · ${volume} · 20 °C`);
  });
});

it("bounds the mash pH target by the elapsed portion of the actual mash", () => {
  const origin = "2026-12-13T10:00:00Z";
  const mash = {
    stage: "mashing",
    entered_at: "2026-12-13T10:10:00Z",
    elapsed_seconds: 900,
    finished: false,
    planned_seconds: 3600,
    delta_seconds: null,
  };
  const target = { lower: 5.2, upper: 5.6 };
  expect(mashPhBand(origin, [mash], target)).toEqual({
    start: 600,
    end: 1500,
    low: 5.2,
    high: 5.6,
  });
  expect(mashPhBand(origin, [{ ...mash, stage: "boil" }], target)).toBeUndefined();
  expect(mashPhBand(origin, [mash], undefined)).toBeUndefined();
});
