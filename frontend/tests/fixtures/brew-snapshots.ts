import type { BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "../../features/report/use-brew-report";

export const brewStart = "2026-10-25T00:00:00Z";

export const brewObserved = "2026-10-25T02:00:00Z";

export function brewSnapshot(overrides: Partial<BrewState> = {}): BrewState {
  return {
    batch_id: "batch-1",
    revision: 1,
    stage: "lautering",
    stage_started_at: brewStart,
    started_at: brewStart,
    observed_at: brewObserved,
    time_zone: "Europe/Riga",
    sparge: { added_l: 0, planned_l: 6, remaining_l: 6 },
    transferred_l: null,
    residual_l: null,
    commands: [],
    journal: [],
    ...overrides,
  };
}

export function brewReport(revision: number, overrides: Partial<BrewReport> = {}): BrewReport {
  const unknown = {
    density: null,
    mass_kg: null,
    potential_kg: null,
    efficiency_pct: null,
    extract_kg_per_kg: null,
  };
  return {
    batch_id: "batch-1",
    revision,
    observed_at: brewObserved,
    stage: "completed",
    start_before_heating: false,
    elapsed_seconds: 3600,
    stages: [
      {
        stage: "boil",
        entered_at: brewStart,
        elapsed_seconds: 3600,
        finished: true,
        planned_seconds: 3300,
        delta_seconds: 300,
      },
    ],
    chiller_type: null,
    cooling_target_c: null,
    use_prechiller: null,
    cooling_c_per_minute: null,
    cooling: [],
    ph: [],
    density: [],
    additions: [],
    boil_conditions: [],
    wcf: [],
    conclusion_issues: [
      {
        conclusion: "total_water",
        point: "mashing",
        reason: "missing_fact",
        subject: "mash_water",
      },
      {
        conclusion: "mash_water_ratio",
        point: "mashing",
        reason: "missing_fact",
        subject: "mash_water",
      },
      {
        conclusion: "observed_wcf",
        point: "wort",
        reason: "not_applicable",
        subject: "wcf_samples",
      },
      { conclusion: "cooling_rate", point: "cooling", reason: "future_stage", subject: "stage" },
    ],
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
    ...overrides,
  };
}

export function completedBrewWithNote(batch_id: string, note: string): BrewState {
  return brewSnapshot({
    batch_id,
    stage: "completed",
    journal: [
      {
        stage: "boil",
        entered_at: brewStart,
        duration_seconds: 3600,
        entries: [
          {
            entry: {
              id: batch_id,
              type: "note",
              stage: "boil",
              occurred_at: brewStart,
              text: note,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
}
