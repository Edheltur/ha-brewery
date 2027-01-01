// Presentation fields from measurement-states.py. Replay supplies fixed event times.
const mashCharge = {
  mash_water: { value: 25, unit: "l" },
  initial_grain: { value: 5.75, unit: "kg" },
};

export const activeMetrics = {
  heatActive: {
    stage: "heating",
    heat: {
      duration_seconds: 1200,
      target_temperature_c: 72,
    },
    commands: [
      {
        kind: "transition",
        name: "finish_heating",
        to: "cooling",
        skipped_actions: [],
        blocking_actions: [],
      },
      {
        kind: "transition",
        name: "cancel_brew",
        to: "cancelled",
        skipped_actions: [],
        blocking_actions: [],
      },
    ],
  },
  mashHeating: {
    stage: "mash_water_heating",
    stage_program: {
      ...mashCharge,
      heating_temperature: { value: 73, unit: "C" },
      initial_other_additions: [],
    },
  },
  mashHeatingWithoutTemperature: {
    stage: "mash_water_heating",
    stage_program: mashCharge,
  },
  mashHeatingWithoutWater: {
    stage: "mash_water_heating",
    stage_program: { initial_grain: mashCharge.initial_grain },
  },
  mashHeatingWithoutGrain: {
    stage: "mash_water_heating",
    stage_program: {
      mash_water: mashCharge.mash_water,
      heating_temperature: { value: 73, unit: "C" },
    },
  },
  mashEmpty: {
    stage: "mashing",
    mash_ph_target: {
      lower: 5.2,
      upper: 5.6,
    },
  },
  mashObserved: {
    stage: "mashing",
    mash_ph_target: {
      lower: 5.2,
      upper: 5.6,
    },
    entries: [
      {
        can_delete: true,
        density: {
          sg: 1.0511729216006658,
          warning_key: "ui.density.outside_recommended_temperature",
        },
        form: {
          data: {},
          schema: [],
        },
        entry: {
          type: "sample",
          hydrometer: {
            instrument: "as3_0_25",
            value: {
              unit: "brix",
              value: 12.54321,
            },
            temperature: {
              unit: "C",
              value: 22.125,
            },
          },
          stage: "mashing",
          id: "mash-card-0",
        },
      },
      {
        can_delete: true,
        form: {
          data: {},
          schema: [],
        },
        entry: {
          type: "sample",
          ph: {
            instrument: "ph818",
            value: {
              unit: "pH",
              value: 5.75,
            },
          },
          stage: "mashing",
          id: "mash-card-1",
        },
      },
    ],
  },
};
