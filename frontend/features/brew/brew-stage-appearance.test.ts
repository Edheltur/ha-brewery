import { expect, it } from "vitest";
import process from "../../../custom_components/brewery/data/process.json";
import { brewStageAppearance, stageAppearance } from "./brew-stage-appearance";

it("explicitly maps every shipped stage and leaves unknown stages neutral", () => {
  expect([...brewStageAppearance.keys()].sort()).toEqual(
    process.stages.map(({ name }) => name).sort(),
  );
  expect(stageAppearance("historical_stage")).toBeUndefined();
});
