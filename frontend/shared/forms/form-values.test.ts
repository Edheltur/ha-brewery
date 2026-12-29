import { describe, expect, it } from "vitest";
import { gravitySample, preparation, waterVolumes } from "./examples";
import { collectValues, validFormDefinition, parseDecimal } from "./form-values";
import type { FormDefinition, FormField } from "./models.jsonschema";

describe("form confirmation", () => {
  it("accepts only disjoint rows of adjacent fields in schema order", () => {
    expect(validFormDefinition(waterVolumes)).toBe(true);
    expect(validFormDefinition({ ...waterVolumes, rows: [["mash", "sparge"]] })).toBe(true);
    for (const rows of [
      [["mash"]],
      [["mash", "unknown"]],
      [["mash", "mash"]],
      [["mash", "reserve"]],
      [["sparge", "mash"]],
      [
        ["mash", "sparge"],
        ["sparge", "reserve"],
      ],
    ]) {
      const fromServer = JSON.parse(JSON.stringify({ ...waterVolumes, rows })) as FormDefinition;
      expect(validFormDefinition(fromServer)).toBe(false);
    }
  });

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
    expect(validFormDefinition(preparation)).toBe(true);
    expect(validFormDefinition({ ...preparation, data: { conditioning: false } })).toBe(false);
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

describe("dependent fields", () => {
  const { schema, data } = gravitySample;

  const dependent = schema.find((field) => "depends_on" in field)!;
  const [sg, brix] = dependent.alternatives;
  const withAlternatives = (first: FormField["selector"], second: FormField["selector"]) => ({
    schema: schema.map((field) =>
      field === dependent
        ? {
            ...dependent,
            alternatives: [
              { ...sg, field: { ...sg.field, selector: first } },
              { ...brix, field: { ...brix.field, selector: second } },
            ] satisfies typeof dependent.alternatives,
          }
        : field,
    ),
    data: {},
  });

  it("rejects number/text alternatives even without a reset", () => {
    const definition = withAlternatives({ text: {} }, brix.field.selector);
    expect(validFormDefinition({ ...definition, data: { scale: "brix", gravity: 12.5 } })).toBe(
      false,
    );
  });

  it("rejects alternatives that change select cardinality", () => {
    const options = [{ value: "x", label_key: "brew.journal.fields.value_unit" }];
    expect(
      validFormDefinition(
        withAlternatives({ select: { options } }, { select: { options, multiple: true } }),
      ),
    ).toBe(false);
  });

  it("rejects dependent switches even with no initial selection", () => {
    expect(validFormDefinition(withAlternatives({ boolean: {} }, { boolean: {} }))).toBe(false);
  });

  it.each(["conditioning", "prechiller"])("rejects selective clearing of switch %s", (target) => {
    expect(
      validFormDefinition({
        ...preparation,
        resets: [{ field: "chiller", targets: [target] }],
      }),
    ).toBe(false);
  });

  it("uses only the selected definition and ignores inapplicable drafts in conditions", () => {
    const fields: typeof schema = [
      ...schema,
      {
        name: "extra",
        label_key: "brew.journal.fields.value_unit",
        visible: { field: "gravity", value: "obsolete" },
        selector: { text: {} },
      },
    ];
    expect(collectValues(fields, { ...data, instrument: "sample" }).values.gravity).toBe(1.05);
    expect(collectValues(fields, { ...data, gravity: 0 }).errors.gravity).toBe("range");
    expect(collectValues(fields, { ...data, scale: "brix", gravity: 0 }).values.gravity).toBe(0);
    expect(collectValues(fields, { scale: "sg" }).errors.gravity).toBe("required");
    expect(collectValues(fields, { scale: "brix" }).errors.gravity).toBeUndefined();
    expect(
      collectValues(
        fields,
        { instrument: "sample", gravity: "obsolete", extra: "hidden" },
        {
          gravity: "invalid input",
        },
      ),
    ).toEqual({ values: { instrument: "sample" }, errors: {} });
  });

  it("rejects invalid relations and ambiguous or mismatched alternatives", () => {
    const [controller, dependent, ...otherFields] = schema;
    if (!(
      "selector" in controller &&
      "select" in controller.selector &&
      "depends_on" in dependent
    )) {
      throw new Error("Expected a dependent field fixture");
    }
    const check = (changed: (typeof schema)[number] = dependent) =>
      validFormDefinition({ ...gravitySample, schema: [controller, changed, ...otherFields] });
    expect(check()).toBe(true);
    expect(check({ ...dependent, depends_on: "unknown" })).toBe(false);
    expect(check({ ...dependent, depends_on: dependent.name })).toBe(false);
    expect(check({ ...dependent, depends_on: "instrument" })).toBe(false);
    expect(
      check({ ...dependent, alternatives: [...dependent.alternatives, dependent.alternatives[0]] }),
    ).toBe(false);
    expect(
      check({ ...dependent, alternatives: [{ ...dependent.alternatives[0], value: "unknown" }] }),
    ).toBe(false);
    expect(check({ ...dependent, name: "different" })).toBe(false);
    const select = controller.selector.select;
    expect(
      validFormDefinition({
        ...gravitySample,
        schema: [
          { ...controller, selector: { select: { ...select, multiple: true } } },
          dependent,
          ...otherFields,
        ],
      }),
    ).toBe(false);
    expect(
      validFormDefinition({
        ...gravitySample,
        schema: [
          {
            ...controller,
            selector: { select: { options: [...select.options, select.options[0]] } },
          },
          dependent,
          ...otherFields,
        ],
      }),
    ).toBe(false);
    for (const targets of [["unknown"], ["scale"], ["gravity", "gravity"]] satisfies [
      string,
      ...string[],
    ][]) {
      expect(validFormDefinition({ ...gravitySample, resets: [{ field: "scale", targets }] })).toBe(
        false,
      );
    }
    expect(
      validFormDefinition({
        ...gravitySample,
        resets: [{ field: "gravity", targets: ["temperature"] }],
      }),
    ).toBe(false);
  });
});
