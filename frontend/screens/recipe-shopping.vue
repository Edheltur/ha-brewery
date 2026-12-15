<script setup lang="ts">
import { computed, ref } from "vue";
import DecimalInput from "../forms/decimal-input.vue";
import { parseDecimal } from "../forms/form-values";
import {
  createQuantityFormatter,
  createRegionalNumberFormatter,
  quantityUnitLabel,
} from "../quantity-format";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ recipe: RecipeResult["recipe"]["beerjson"]; disabled?: boolean }>();
const emit = defineEmits<{ sending: [boolean] }>();
const { hass, i18n, formatting } = useRecipeScreenUi();
const ingredients = props.recipe.ingredients;
const yeastTypes = new Set(["ale", "brett", "champagne", "kveik", "lager", "wheat", "wine"]);
const groups = [
  ["malt", ingredients.fermentable_additions?.filter((item) => item.type === "grain")],
  ["hop", ingredients.hop_additions],
  ["yeast", ingredients.culture_additions?.filter((item) => yeastTypes.has(item.type))],
] as const;

const unitFamilies: readonly Readonly<Record<string, number>>[] = [
  { mg: 0.001, g: 1, kg: 1000, lb: 453.59237, oz: 28.349523125 },
  // BeerJSON uses US customary units unless the unit explicitly specifies imperial.
  {
    ml: 1,
    l: 1000,
    tsp: 4.92892159375,
    tbsp: 14.78676478125,
    floz: 29.5735295625,
    cup: 236.5882365,
    pt: 473.176473,
    qt: 946.352946,
    gal: 3785.411784,
    bbl: 117347.765304,
    ifloz: 28.4130625,
    ipt: 568.26125,
    iqt: 1136.5225,
    igal: 4546.09,
    ibbl: 163659.24,
  },
  { each: 1, unit: 1 },
];

const { language, numberFormat } = formatting.value;
const decimal = createRegionalNumberFormatter(language, numberFormat, {
  useGrouping: false,
  maximumSignificantDigits: 21,
  numberingSystem: "latn",
});
const checkboxReady = ref(Boolean(customElements.get("ha-checkbox")));
if (!checkboxReady.value) {
  void customElements.whenDefined("ha-checkbox").then(() => (checkboxReady.value = true));
}

const purchases = new Map<
  string,
  {
    kind: (typeof groups)[number][0];
    name: string;
    unit: string;
    alphaAcid: number | undefined;
    value: number;
  }
>();
for (const [kind, items] of groups) {
  for (const ingredient of items ?? []) {
    const { name, amount } = ingredient;
    if (!amount || amount.value <= 0) continue;

    const alphaAcid = "alpha_acid" in ingredient ? ingredient.alpha_acid?.value : undefined;
    const family = unitFamilies.findIndex((units) => Object.hasOwn(units, amount.unit));
    const key = JSON.stringify([kind, name, alphaAcid, family < 0 ? amount.unit : family]);
    const purchase = purchases.get(key);
    if (purchase) {
      const units = unitFamilies[family];
      purchase.value +=
        purchase.unit === amount.unit
          ? amount.value
          : (amount.value * units[amount.unit]) / units[purchase.unit];
    } else {
      purchases.set(key, { kind, name, unit: amount.unit, alphaAcid, value: amount.value });
    }
  }
}

const rows = ref(
  [...purchases.values()].map(({ value, ...purchase }) => ({
    ...purchase,
    quantity: decimal.format(value),
    selected: true,
  })),
);

const sending = ref(false);
const result = ref<{ added: number; failed: number }>();
const unavailable = ref(false);
const selected = computed(() => rows.value.filter((row) => row.selected));
const quantities = computed(() =>
  selected.value.map((row) => ({ row, quantity: parseDecimal(row.quantity) })),
);
const canSend = computed(
  () =>
    quantities.value.length > 0 &&
    quantities.value.every(({ quantity }) => quantity !== undefined && quantity > 0),
);
function rowLabel(row: (typeof rows.value)[number]) {
  const name =
    row.alphaAcid === undefined ? row.name : `${row.name} (${decimal.format(row.alphaAcid)} % AA)`;
  return i18n.value.t(`ui.shopping.${row.kind}`, { name });
}

async function send() {
  const client = hass.value;
  if (!client || props.disabled || sending.value || !canSend.value) return;

  const format = createQuantityFormatter(i18n.value, client.language, client.locale?.number_format);
  const items = quantities.value.map(({ row, quantity }) => ({
    row,
    item: `${rowLabel(row)} — ${format.quantity({ value: quantity!, unit: row.unit }, "source")}`,
  }));

  sending.value = true;
  emit("sending", true);
  unavailable.value = false;
  result.value = undefined;
  try {
    const entities = await client.callWS<
      { entity_id: string; platform: string; disabled_by: string | null }[]
    >({ type: "config/entity_registry/list" });
    const target = entities.find(
      ({ entity_id, platform, disabled_by }) =>
        platform === "shopping_list" && entity_id.startsWith("todo.") && disabled_by === null,
    );
    if (!target) {
      unavailable.value = true;
      return;
    }

    let added = 0;
    for (const { row, item } of items) {
      const current = hass.value;
      const state = current?.states?.[target.entity_id];
      if (!current || !state || state.state === "unavailable") {
        unavailable.value = true;
        break;
      }
      try {
        await current.callWS({
          type: "call_service",
          domain: "todo",
          service: "add_item",
          target: { entity_id: target.entity_id },
          service_data: { item },
        });
        row.selected = false;
        added++;
      } catch {
        // Leave the failed row selected for an explicit retry.
      }
    }
    if (added || !unavailable.value) result.value = { added, failed: items.length - added };
  } catch {
    result.value = { added: 0, failed: items.length };
  } finally {
    sending.value = false;
    emit("sending", false);
  }
}
</script>

<template>
  <ha-expansion-panel v-if="rows.length" :header="i18n.t('ui.shopping.title') ?? ''">
    <div
      v-for="(row, index) in rows"
      :key="index"
      class="row"
      role="group"
      :aria-label="rowLabel(row)"
    >
      <ha-checkbox
        v-if="checkboxReady"
        :checked.prop="row.selected"
        :disabled.prop="Boolean(disabled || sending)"
        @change="row.selected = ($event.currentTarget as HTMLInputElement).checked"
      >
        {{ rowLabel(row) }}
      </ha-checkbox>
      <label v-else>
        <input v-model="row.selected" type="checkbox" :disabled="disabled || sending" />
        {{ rowLabel(row) }}
      </label>
      <DecimalInput
        :value="row.quantity"
        :label="i18n.t('ui.fields.amount')"
        :unit="quantityUnitLabel(i18n, row.unit)"
        :disabled="disabled || sending || !row.selected"
        @input="row.quantity = $event"
      />
    </div>
    <ha-button :disabled="disabled || sending || !canSend" @click="send">
      {{ i18n.t("ui.shopping.send") }}
    </ha-button>
    <p v-if="sending" role="status">{{ i18n.t("ui.shopping.sending") }}</p>
    <p v-if="unavailable" role="alert">{{ i18n.t("ui.shopping.unavailable") }}</p>
    <p v-if="result?.failed" role="alert">{{ i18n.t("ui.shopping.failed", result) }}</p>
    <p v-else-if="result" role="status">{{ i18n.t("ui.shopping.added", result) }}</p>
  </ha-expansion-panel>
</template>

<style scoped>
ha-expansion-panel {
  margin-block: 16px;
}
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
  gap: 8px;
  margin-block: 8px;
}
ha-checkbox {
  display: block;
  min-width: 0;
}
ha-checkbox::part(label) {
  min-width: 0;
  white-space: normal;
}
</style>
