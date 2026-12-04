import { describe, expect, it } from "vitest";
import { gravitySample, preparation, waterVolumes } from "./examples";
import { collectValues, hasBooleanDefaults, parseDecimal } from "./form-values";

describe("form confirmation", () => {
  it("keeps precise quantities and zero and rejects a cleared required number", () => {
    expect(collectValues(waterVolumes.schema, { mash: 24.00001, sparge: 0, reserve: 2 })).toEqual({
      values: { mash: 24.00001, sparge: 0, reserve: 2 },
      errors: {},
    });
    expect(collectValues(waterVolumes.schema, { mash: 24, sparge: 0 }).errors).toEqual({
      reserve: "required",
    });
  });

  it("keeps absent, false, and empty selection distinct", () => {
    expect(
      collectValues(preparation.schema, { chiller: "none", conditioning: false, grain: [] }).values,
    ).toEqual({ chiller: "none", conditioning: false, grain: [] });
    expect(collectValues(preparation.schema, { chiller: "none" }).values).toEqual({
      chiller: "none",
    });
  });

  it("accepts explicit false defaults, including for a hidden switch", () => {
    expect(hasBooleanDefaults(preparation)).toBe(true);
    expect(hasBooleanDefaults({ ...preparation, data: { conditioning: false } })).toBe(false);
  });

  it("validates a whole-number step relative to its minimum", () => {
    const schema = [
      {
        name: "count",
        label_key: "ui.fields.amount",
        selector: { number: { mode: "box", min: 101, step: 2 } },
      },
    ] satisfies typeof waterVolumes.schema;
    expect(collectValues(schema, { count: 103 })).toEqual({ values: { count: 103 }, errors: {} });
    expect(collectValues(schema, { count: 102 }).errors).toEqual({ count: "step" });
    expect(collectValues(schema, { count: 103.000000000001 }).errors).toEqual({ count: "step" });
    expect(collectValues(schema, { count: 100 }).errors).toEqual({ count: "range" });
  });

  it("keeps the previous draft for a hidden field and omits it from confirmation", () => {
    const draft = { chiller: "plate", conditioning: false, prechiller: true, grain: ["1"] };
    expect(collectValues(preparation.schema, draft).values).toEqual({
      chiller: "plate",
      conditioning: false,
      grain: ["1"],
    });
    expect(
      collectValues(preparation.schema, { ...draft, chiller: "immersion" }).values.prechiller,
    ).toBe(true);
  });

  it("keeps local date and time and checks allowed options and numeric bounds", () => {
    const draft = {
      gravity: 1.04238,
      instrument: "Hydrometer",
      scale: "unknown",
      temperature: 101,
      date: "2026-12-04",
      observed_at: "2026-12-04T18:47:23",
    };
    expect(collectValues(gravitySample.schema, draft)).toEqual({
      values: {
        gravity: 1.04238,
        instrument: "Hydrometer",
        date: "2026-12-04",
        observed_at: "2026-12-04T18:47:23",
      },
      errors: { scale: "invalid", temperature: "range" },
    });
  });

  it("treats a cleared optional number as absent and a partial decimal as invalid", () => {
    const draft = { gravity: 1.04238, instrument: "Hydrometer", scale: "sg" };
    expect(collectValues(gravitySample.schema, draft, { temperature: "" })).toEqual({
      values: draft,
      errors: {},
    });
    expect(collectValues(gravitySample.schema, draft, { temperature: "-" }).errors).toEqual({
      temperature: "invalid",
    });
  });
});

describe("decimal input", () => {
  it.each(["2,12547", "2.12547"])("reads %s with full precision", (raw) => {
    expect(parseDecimal(raw)).toBe(2.12547);
  });

  it.each(["1,2.4", "2,", "2 125", "NaN", "1e2", ""])("does not turn %s into a number", (raw) => {
    expect(parseDecimal(raw)).toBeUndefined();
  });
});
