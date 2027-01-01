import type { InjectionKey } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { isFermentationAnchor } from "./fermentation-data";

type Entry = BrewState["journal"][number]["entries"][number]["entry"];
export type FermentationAnchor = Extract<Entry, { type: "transfer" | "fermenter_preparation" }>;

export function fermentationPortions(entries: readonly Entry[]) {
  const portions = new Map<string, FermentationAnchor>();
  for (const entry of entries) {
    if (
      isFermentationAnchor(entry) &&
      (entry.type === "fermenter_preparation" || entry.stage === "transfer")
    ) {
      portions.set(entry.id, entry);
    }
  }
  return [...portions.values()];
}

export interface FermentationOutlet {
  batchId: string;
  target: HTMLElement;
  anchors: readonly FermentationAnchor[];
  report: boolean;
  stale?: boolean;
  onLinked?: (ids: readonly string[]) => void;
}

export const fermentationOutletKey: InjectionKey<(outlet: FermentationOutlet) => () => void> =
  Symbol("fermentation outlet");
