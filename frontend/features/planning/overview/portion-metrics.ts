import {
  exactFermentation,
  fermentationStatus,
  type FermentationData,
  type TransferLink,
} from "../../fermentation/fermentation-data";

type Readings = {
  status: ReturnType<typeof fermentationStatus>["status"];
  og?: { value: number; unit: "sg" | "%" };
  gravity?: { value: number; unit: "sg" | "%" };
  abv?: { value: number; unit: "sg" | "%" };
};

export function portionMetrics(
  data: FermentationData,
  portion: TransferLink,
  now: number,
): Readings {
  const status = fermentationStatus(data, portion, now).status;
  if (status === "unlinked" || status === "no_data") return { status };
  const matches = data.batches.filter((batch) =>
    portion.fermentation_batch_id
      ? batch.id === portion.fermentation_batch_id
      : batch.device === portion.fermentation_device_id,
  );
  const batch = matches[0];
  if (
    matches.length !== 1 ||
    !batch ||
    (portion.fermentation_device_id && batch.device !== portion.fermentation_device_id)
  )
    return { status: "no_data" };
  const id = batch.id;

  function reading(role: "og" | "fg" | "sg" | "abv" | "final_abv", unit: "sg" | "%") {
    const match = exactFermentation(data.batches, id, role);
    const state = match && data.states?.[match.entity];
    if (state?.attributes?.unit_of_measurement !== (unit === "sg" ? "SG" : "%")) return;
    const value = state.state.trim() ? Number(state.state) : NaN;
    if (Number.isFinite(value) && (unit === "%" || value > 0)) return { value, unit };
  }

  return {
    status,
    og: reading("og", "sg"),
    gravity:
      status === "active"
        ? reading("sg", "sg")
        : status === "ended"
          ? reading("fg", "sg")
          : undefined,
    abv:
      status === "active"
        ? reading("abv", "%")
        : status === "ended"
          ? reading("final_abv", "%")
          : undefined,
  };
}
