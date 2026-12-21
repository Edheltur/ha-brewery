import type { BrewReport } from "../../features/report/use-brew-report";
import type { BrewState } from "../../websocket/models.jsonschema";

const start = "2026-12-14T10:00:00Z";
export const mashStart = "2026-12-14T08:30:00Z";
const boilStart = "2026-12-14T09:00:00Z";
export const observed = "2026-12-14T10:01:30Z";
export const cooling = [
  { occurred_at: start, temperature_c: 95 },
  { occurred_at: "2026-12-14T10:01:00Z", temperature_c: 42.5 },
];
export const densityForm = {
  schema: [
    {
      name: "occurred_at",
      label_key: "brew.journal.fields.occurred_at",
      required: true,
      selector: { datetime: {} },
    },
    {
      name: "instrument",
      label_key: "brew.journal.fields.instrument",
      required: true,
      selector: {
        select: {
          options: [
            { value: "optical", label_key: "instruments.optical.title", label: "Refractometer" },
          ],
        },
      },
    },
    {
      name: "value",
      label_key: "brew.journal.fields.value",
      required: true,
      selector: { number: { mode: "box", step: "any", unit_of_measurement: "brix" } },
    },
  ],
  data: { occurred_at: "2026-12-14T10:01:00", instrument: "optical", value: 12.5 },
} satisfies BrewState["journal"][number]["entries"][number]["form"];

export function coolingState(): BrewState {
  return {
    batch_id: "batch-1",
    revision: 1,
    stage: "cooling",
    stage_started_at: start,
    started_at: start,
    observed_at: observed,
    time_zone: "UTC",
    sparge: null,
    transferred_l: null,
    residual_l: null,
    commands: [],
    cooling,
    journal: [
      {
        stage: "cooling",
        entered_at: start,
        duration_seconds: 90,
        entries: [
          {
            entry: {
              id: "density-1",
              type: "measurement",
              metric: "density",
              stage: "cooling",
              occurred_at: cooling[1]!.occurred_at,
              instrument: "optical",
              temperature: { value: 20, unit: "C" },
              value: { value: 12.5, unit: "brix" },
            },
            form: densityForm,
            can_delete: true,
          },
        ],
      },
    ],
  };
}

export const phReading = {
  id: "ph-1",
  type: "measurement",
  stage: "mashing",
  metric: "ph",
  value: { value: 5.3, unit: "pH" },
  occurred_at: "2026-12-14T08:30:10Z",
} as const;
const boiled: BrewReport["boil_conditions"] = [
  {
    id: "boil-1",
    type: "boil_conditions",
    stage: "boil",
    occurred_at: boilStart,
    power_w: 2500,
    lid_open: true,
  },
  {
    id: "boil-2",
    type: "boil_conditions",
    stage: "boil",
    occurred_at: "2026-12-14T09:30:00Z",
    power_w: 1800,
    lid_open: false,
  },
];
const pairedAt = cooling[1]!.occurred_at;
type JournalRow = BrewState["journal"][number]["entries"][number];
export function fact(entry: JournalRow["entry"]): JournalRow {
  return { entry, form: { schema: [], data: {} }, can_delete: true };
}

export function fullReportState(): BrewState {
  const snapshot = coolingState();
  const coolingStage = snapshot.journal[0]!;
  coolingStage.entries.unshift(
    fact({
      id: "hydro-1",
      stage: "cooling",
      type: "measurement",
      metric: "density",
      instrument: "hydrometer",
      occurred_at: pairedAt,
      value: { value: 1.05, unit: "sg" },
      temperature: { value: 20, unit: "C" },
    }),
  );
  const optical = coolingStage.entries[1]!.entry;
  if (optical.type === "measurement" && optical.metric === "density")
    optical.paired_with = "hydro-1";
  return {
    ...snapshot,
    started_at: mashStart,
    journal: [
      {
        stage: "mashing",
        entered_at: mashStart,
        duration_seconds: 1800,
        entries: [fact(phReading)],
      },
      {
        stage: "boil",
        entered_at: boilStart,
        duration_seconds: 3600,
        entries: boiled.map(fact),
      },
      coolingStage,
    ],
  };
}

export function fullReport(): BrewReport {
  const unknown = {
    density: null,
    mass_kg: null,
    potential_kg: null,
    efficiency_pct: null,
    extract_kg_per_kg: null,
  };
  return {
    batch_id: "batch-1",
    revision: 1,
    observed_at: observed,
    stage: "cooling",
    start_before_heating: false,
    elapsed_seconds: 5490,
    stages: [
      ...[
        { stage: "mashing", entered_at: mashStart, elapsed_seconds: 1800 },
        { stage: "boil", entered_at: boilStart, elapsed_seconds: 3600 },
      ].map((stage) => ({ ...stage, finished: true, planned_seconds: null, delta_seconds: null })),
      {
        stage: "cooling",
        entered_at: start,
        elapsed_seconds: 90,
        finished: false,
        planned_seconds: null,
        delta_seconds: null,
      },
    ],
    chiller_type: null,
    cooling_target_c: null,
    use_prechiller: null,
    cooling_c_per_minute: null,
    cooling,
    ph: [{ stage: "mashing", occurred_at: phReading.occurred_at, ph: phReading.value.value }],
    density: [{ stage: "cooling", occurred_at: pairedAt, density: { plato: 12.4, sg: 1.05 } }],
    additions: [],
    boil_conditions: boiled,
    wcf: [
      {
        hydrometer: "hydrometer",
        refractometer: "optical",
        applied_wcf: 1.04,
        average: 1.05,
        delta: 0.01,
        minimum: 1.05,
        maximum: 1.05,
        count: 1,
        samples: [
          {
            hydrometer_entry_id: "hydro-1",
            refractometer_entry_id: "density-1",
            hydrometer_plato: 12.4,
            refractometer_brix_before_wcf: 13.02,
            wcf: 1.05,
            sg_difference: 0.0005,
          },
        ],
      },
    ],
    conclusion_issues: [],
    volumes: {
      mash_water_l: null,
      sparge_water_l: null,
      boil_top_up_l: null,
      total_water_l: null,
      boil_start_l: 20,
      planned_boil_start_l: 20,
      boil_start_delta_l: 0,
      boil_end_l: 21,
      transferred_l: 0,
      residual_l: null,
      planned_transfer_l: 19,
      transfer_delta_l: -19,
      water_yield_pct: null,
      mash_water_l_per_kg: null,
      water_l_per_transferred_l: null,
      pre_boil_volume_difference_l: null,
      post_boil_volume_difference_l: 21,
      transferred_wort_pct: 0,
      evaporation_balance_l: -1,
      evaporation_l_per_hour: -1,
      evaporation_pct_per_hour: -5,
    },
    extract: {
      planned_brewhouse_efficiency_pct: 75,
      brewhouse_efficiency_delta_pp: null,
      boil_start: { ...unknown, mass_kg: 2.4 },
      boil_end: { ...unknown, mass_kg: 3, potential_kg: 2.5, efficiency_pct: 120 },
      fermenters_estimate: unknown,
      grain_kg: 5,
      estimated_pre_boil_water_loss_kg: null,
      estimated_pre_boil_water_loss_kg_per_kg: null,
      unrecovered_mash_extract_kg: null,
      pre_boil_extract_kg_per_kg: 0.48,
      boil_added_extract_kg: 1.6,
      boil_extract_balance_kg: -1,
      extract_left_out_of_fermenters_kg: null,
      target_density: { sg: 1.052, plato: 12.9 },
      final_density_delta: null,
    },
  };
}
