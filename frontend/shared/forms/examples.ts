import type { FormDefinition } from "./models.jsonschema";

export const waterVolumes: FormDefinition = {
  schema: [
    {
      name: "mash",
      label_key: "batch.fields.mash_water_volume",
      selector: {
        number: {
          mode: "box",
          min: 0,
          step: "any",
          unit_of_measurement: "l",
          unit_label_key: "units.volume.l",
        },
      },
      required: true,
    },
    {
      name: "sparge",
      label_key: "batch.fields.sparge_water_volume",
      selector: {
        number: {
          mode: "box",
          min: 0,
          step: "any",
          unit_of_measurement: "l",
          unit_label_key: "units.volume.l",
        },
      },
      required: true,
    },
    {
      name: "reserve",
      label_key: "batch.fields.sparge_water_reserve_volume",
      selector: {
        number: {
          mode: "box",
          min: 0,
          step: "any",
          unit_of_measurement: "l",
          unit_label_key: "units.volume.l",
        },
      },
      required: true,
    },
  ],
  data: { mash: 24, sparge: 12, reserve: 2 },
};

export const preparation: FormDefinition = {
  schema: [
    {
      name: "chiller",
      label_key: "batch.fields.chiller_type",
      selector: {
        select: {
          options: [
            { value: "immersion", label_key: "batch.chiller_types.immersion.title" },
            { value: "counterflow", label_key: "batch.chiller_types.counterflow.title" },
            { value: "plate", label_key: "batch.chiller_types.plate.title" },
            { value: "none", label_key: "batch.chiller_types.none.title" },
          ],
        },
      },
      required: true,
    },
    {
      name: "conditioning",
      label_key: "batch.fields.grain_conditioning",
      selector: { boolean: {} },
    },
    {
      name: "prechiller",
      label_key: "batch.fields.use_prechiller",
      visible: { field: "chiller", value: "immersion" },
      selector: { boolean: {} },
    },
    {
      name: "grain",
      label_key: "batch.fields.milling_indices",
      selector: {
        select: {
          multiple: true,
          options: [
            { value: "0", label_key: "ui.form.pilsner_malt" },
            { value: "1", label_key: "ui.form.wheat_malt" },
            { value: "2", label_key: "ui.form.vienna_malt" },
            { value: "3", label_key: "ui.form.munich_malt" },
            { value: "4", label_key: "ui.form.rye_malt" },
            { value: "5", label_key: "ui.form.oat_malt" },
          ],
        },
      },
    },
  ],
  data: { chiller: "immersion", conditioning: false, prechiller: false, grain: [] },
};

export const gravitySample: FormDefinition = {
  schema: [
    {
      name: "scale",
      label_key: "brew.journal.fields.value_unit",
      selector: {
        select: {
          options: [
            { value: "sg", label_key: "ui.form.specific_gravity" },
            { value: "brix", label_key: "ui.form.brix" },
          ],
        },
      },
    },
    {
      name: "gravity",
      depends_on: "scale",
      alternatives: [
        {
          value: "sg",
          field: {
            name: "gravity",
            label_key: "brew.journal.fields.value",
            helper_key: "ui.form.specific_gravity",
            selector: {
              number: { mode: "box", min: 0.99, max: 1.15, step: "any", unit_of_measurement: "sg" },
            },
            required: true,
          },
        },
        {
          value: "brix",
          field: {
            name: "gravity",
            label_key: "brew.journal.fields.value",
            helper_key: "ui.form.brix",
            selector: {
              number: {
                mode: "box",
                min: 0,
                max: 32,
                step: "any",
                unit_of_measurement: "brix",
                unit_label_key: "units.recipe_target.brix",
              },
            },
          },
        },
      ],
    },
    {
      name: "instrument",
      label_key: "brew.journal.fields.instrument",
      selector: { text: {} },
      required: true,
    },
    {
      name: "temperature",
      label_key: "brew.journal.fields.temperature",
      selector: {
        number: {
          mode: "box",
          min: -10,
          max: 100,
          step: "any",
          unit_of_measurement: "C",
          unit_label_key: "ui.form.celsius",
        },
      },
    },
    {
      name: "checkpoint",
      label_key: "brew.journal.fields.checkpoint",
      selector: {
        select: {
          options: [
            { value: "start", label_key: "brew.checkpoints.start.title" },
            { value: "end", label_key: "brew.checkpoints.end.title" },
          ],
        },
      },
    },
    {
      name: "date",
      label_key: "brew.fields.planned_at",
      selector: { date: {} },
    },
    {
      name: "observed_at",
      label_key: "brew.journal.fields.occurred_at",
      selector: { datetime: {} },
    },
  ],
  data: { scale: "sg", gravity: 1.05, temperature: 20 },
  resets: [{ field: "scale", targets: ["gravity", "temperature"] }],
};
