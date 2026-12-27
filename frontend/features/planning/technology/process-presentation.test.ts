import { expect, it } from "vitest";
import { processPresentation } from "./process-presentation";

it.each([
  ["extract", ["mashing", "cooling"], { grain: true, cooling: true }],
  ["mead", ["preparation", "completed"], { grain: false, cooling: false }],
])("uses the pinned stages for a %s snapshot", (type, stages, expected) => {
  const snapshot = {
    batch: {
      id: "batch",
      brew: {
        recipe: { beerjson: { type } },
        process: { stages: stages.map((name) => ({ name })) },
      },
    },
  };
  expect(processPresentation(snapshot as Parameters<typeof processPresentation>[0])).toEqual(
    expected,
  );
});
