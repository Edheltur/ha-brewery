import type { ShallowRef } from "vue";

export const instrumentPrinciples = ["hydrometer", "refractometer", "ph_meter"] as const;
export type InstrumentPrinciple = (typeof instrumentPrinciples)[number];

export type StartBrewDraft = {
  batchId: string;
  instruments: string[];
  useRecipeHops?: boolean;
  expanded: InstrumentPrinciple[];
};

export type StartBrewSession = { draft: ShallowRef<StartBrewDraft | undefined> };
