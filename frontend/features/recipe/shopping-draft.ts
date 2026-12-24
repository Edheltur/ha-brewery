import { ref } from "vue";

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
      unconfirmed?: boolean;
    }[];
    sending: boolean;
    destination?: { entityId: string; userId: string | undefined };
    result?: { added: number; failed: number };
  }>();
}

export type ShoppingDraft = NonNullable<ReturnType<typeof createShoppingDraft>["value"]>;

export type ShoppingSession = { draft: ReturnType<typeof createShoppingDraft> };
