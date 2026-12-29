import { expect, it } from "vitest";
import { groupHopNeighbors } from "./hop-neighbors";

it("keeps recipe order and indexes when a stage returns after a different step or use", () => {
  const a = { use: "add_to_boil", step: 1 };
  const b = { ...a, step: 2 };
  const c = { use: "add_to_fermentation", step: 1 };
  const rows = [a, a, b, a, c, a];
  const groups = groupHopNeighbors(rows, (row) => row);
  expect(groups.map(({ stage }) => stage)).toEqual([a, b, a, c, a]);
  expect(groups.map(({ entries }) => entries.map(({ index }) => index))).toEqual([
    [0, 1],
    [2],
    [3],
    [4],
    [5],
  ]);
});
