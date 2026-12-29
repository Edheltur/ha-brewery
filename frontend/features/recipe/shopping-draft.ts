import { ref } from "vue";

type ShoppingDestination = { entityId: string; userId: string | undefined };

export function createShoppingDraft() {
  return ref<{
    key: string;
    rows: {
      kind: "fermentable" | "hop" | "yeast" | "miscellaneous";
      name: string;
      type?: string;
      grainGroup?: string;
      unit: string;
      alphaAcid: number | undefined;
      quantity: string;
      selected: boolean;
      unconfirmed?: ShoppingDestination;
    }[];
    sending: boolean;
    destination?: ShoppingDestination;
    result?: { added: number; failed: number; unavailable: boolean };
  }>();
}

export type ShoppingDraft = NonNullable<ReturnType<typeof createShoppingDraft>["value"]>;

export type ShoppingSession = { draft: ReturnType<typeof createShoppingDraft> };
