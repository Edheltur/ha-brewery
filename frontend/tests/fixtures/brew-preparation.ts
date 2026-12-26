import type { BrewState } from "../../websocket/models.jsonschema";
import { brewSnapshot } from "./brew-snapshots";

export function preparationSnapshot() {
  const operation = {
    kind: "action",
    name: "prepare_brewery",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } satisfies BrewState["commands"][number];
  const transition = {
    kind: "transition",
    name: "start_mash_water_heating",
    to: "mash_water_heating",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  return brewSnapshot({
    stage: "preparation",
    sparge: null,
    stage_program: {
      mash_water: { value: 21, unit: "l" },
      heating_temperature: { value: 73, unit: "C" },
      mash: {
        seconds: 2700,
        rests: [{ name: "Saccharification", seconds: 2700, temperature: { value: 65, unit: "C" } }],
      },
      boil: {
        seconds: 3600,
        additions: [
          {
            kind: "miscellaneous",
            index: 1,
            name: "Whirlfloc",
            number: 1,
            command: "add_miscellaneous",
            phase: "boil",
            temperature: null,
            step: null,
            step_offset_seconds: null,
            amount: { value: 1, unit: "unit" },
            from_start_seconds: 3000,
            to_end_seconds: 600,
          },
        ],
      },
    },
    commands: [operation, transition],
  });
}
