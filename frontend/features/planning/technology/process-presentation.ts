import type { Commands } from "../../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];

export function processPresentation(batch: Batch | undefined) {
  const brew = batch?.batch.brew;
  if (brew && "process" in brew) {
    const stages = brew.process.stages;
    return {
      grain: stages.some(({ name }) => name === "mashing"),
      cooling: stages.some(({ name }) => name === "cooling"),
    };
  }
  const mode = batch?.process_selection?.mode;
  return {
    grain: mode ? mode === "all_grain" : batch?.water_scaling_mode !== "total",
    cooling: mode !== "mix" && mode !== "soda",
  };
}
