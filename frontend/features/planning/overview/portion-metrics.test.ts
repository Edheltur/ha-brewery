import { expect, it } from "vitest";
import type { FermentationData } from "../../fermentation/fermentation-data";
import { portionMetrics } from "./portion-metrics";

const portion = {
  id: "transfer-1",
  fermentation_batch_id: "batch-1",
  fermentation_device_id: "device-1",
};
const active = {
  id: "batch-1",
  device: "device-1",
  start: 100,
  end: null,
  roles: { og: "og", sg: "sg", fg: "fg", abv: "abv", final_abv: "final" },
};
const data: FermentationData = {
  batches: [active, { ...active, id: "batch-2", device: "device-2", roles: { sg: "other" } }],
  states: {
    og: { state: "1.053", attributes: { unit_of_measurement: "SG" } },
    sg: { state: "1.021", attributes: { unit_of_measurement: "SG" } },
    fg: { state: "1.010", attributes: { unit_of_measurement: "SG" } },
    abv: { state: "0", attributes: { unit_of_measurement: "%" } },
    final: { state: "unavailable", attributes: { unit_of_measurement: "%" } },
    other: { state: "1.078", attributes: { unit_of_measurement: "SG" } },
  },
};

it("uses the observation's role for each phase and preserves zero and unknown", () => {
  expect(portionMetrics(data, portion, 99)).toEqual({
    status: "waiting",
    og: { value: 1.053, unit: "sg" },
    gravity: undefined,
    abv: undefined,
  });
  const result = portionMetrics(data, portion, 150);
  expect(result).toEqual({
    status: "active",
    og: { value: 1.053, unit: "sg" },
    gravity: { value: 1.021, unit: "sg" },
    abv: { value: 0, unit: "%" },
  });
  const ended = { ...data, batches: [{ ...active, end: 140 }, data.batches[1]!] };
  expect(portionMetrics(ended, portion, 150)).toEqual({
    status: "ended",
    og: { value: 1.053, unit: "sg" },
    gravity: { value: 1.01, unit: "sg" },
    abv: undefined,
  });
  expect(portionMetrics(data, portion, 150)).toEqual(result);
});

it("rejects missing, conflicting and shared links without borrowing another reading", () => {
  expect(portionMetrics(data, { ...portion, fermentation_batch_id: "batch-2" }, 150)).toEqual({
    status: "no_data",
  });
  expect(portionMetrics({ ...data, batches: data.batches.slice(1) }, portion, 150)).toEqual({
    status: "no_data",
  });
  expect(portionMetrics(data, { id: portion.id }, 150)).toEqual({ status: "unlinked" });
  const shared = { ...data, batches: [active, { ...data.batches[1]!, roles: { sg: "sg" } }] };
  expect(portionMetrics(shared, portion, 150).gravity).toBeUndefined();
});
