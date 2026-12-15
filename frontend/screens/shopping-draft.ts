import { ref } from "vue";

export function createShoppingDraft() {
  return ref<{
    key: string;
    rows: {
      kind: "malt" | "hop" | "yeast";
      name: string;
      unit: string;
      alphaAcid: number | undefined;
      quantity: string;
      selected: boolean;
    }[];
    sending: boolean;
  }>();
}

export type ShoppingDraft = NonNullable<ReturnType<typeof createShoppingDraft>["value"]>;
