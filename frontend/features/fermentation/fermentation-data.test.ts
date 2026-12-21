import { describe, expect, it } from "vitest";
import { fermentationStatus, type FermentationData } from "./fermentation-data";

const first = {
  id: "transfer-1",
  fermentation_batch_id: "batch-1",
  fermentation_entry_id: "entry-1",
};
const second = {
  id: "transfer-2",
  fermentation_batch_id: "batch-2",
  fermentation_entry_id: "entry-2",
};
const data: FermentationData = {
  batches: [
    {
      id: "batch-1",
      device: "device-1",
      start: 100,
      end: 200,
      roles: {
        duration: "duration1",
        abv: "abv1",
        extract: "extract1",
        delta_extract: "delta1",
        final_abv: "finalAbv1",
        final_extract: "finalExtract1",
      },
    },
    { id: "batch-2", device: "device-2", start: null, end: null, roles: { abv: "abv2" } },
  ],
  states: {
    duration1: { state: "2", attributes: { unit_of_measurement: "d" } },
    abv1: { state: "0" },
    extract1: { state: "unavailable" },
    delta1: { state: "-0.81" },
    finalAbv1: { state: "5.5" },
    abv2: { state: "6" },
  },
};

describe("linked fermentation projection", () => {
  it("does not restore a cleared end from an older batch snapshot", () => {
    const [batch] = data.batches;
    if (!batch) throw new Error("Missing test batch");
    const updated = {
      batches: [{ ...batch, roles: { ...batch.roles, end: "end1" } }],
      states: { ...data.states, end1: { state: "unknown" } },
    };
    expect(fermentationStatus(updated, first, 300).status).toBe("active");
  });
  it("uses each transfer's authorized roles and keeps missing readings independent", () => {
    expect(fermentationStatus(data, first, 99).status).toBe("waiting");
    expect(fermentationStatus(data, first, 180)).toMatchObject({
      status: "active",
      device: "device-1",
      duration: 172800,
      abv: 0,
      extract: null,
      delta: -0.81,
    });
    expect(fermentationStatus(data, second, 180)).toMatchObject({
      status: "no_start",
      device: "device-2",
    });
    expect(fermentationStatus(data, first, 200)).toMatchObject({
      status: "ended",
      abv: 5.5,
      extract: null,
    });
    expect(fermentationStatus({ ...data, batches: [data.batches[1]!] }, first, 200)).toEqual({
      status: "no_data",
    });
    expect(fermentationStatus(data, { id: first.id }, 200)).toEqual({ status: "unlinked" });
  });
});
