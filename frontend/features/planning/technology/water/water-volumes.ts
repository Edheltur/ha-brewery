import type { FormValues } from "../../../../shared/forms/models.jsonschema";

export const volumes = [
  "mash_water_volume",
  "sparge_water_volume",
  "sparge_water_reserve_volume",
] as const;
export function waterVolumes(values: Partial<FormValues>) {
  const { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume } = values;
  if (
    typeof mash_water_volume === "number" &&
    typeof sparge_water_volume === "number" &&
    typeof sparge_water_reserve_volume === "number"
  ) {
    return { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume };
  }
}
