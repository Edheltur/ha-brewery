import type { BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "../../features/report/use-brew-report";
import { reportVolumesAndExtract } from "./report-volumes-extract";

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
    ...reportVolumesAndExtract(),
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
