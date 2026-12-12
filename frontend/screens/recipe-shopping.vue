<script setup lang="ts">
import { computed, ref } from "vue";
import { parseDecimal } from "../forms/form-values";
import { createQuantityFormatter, quantityUnitLabel } from "../quantity-format";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ recipe: RecipeResult["recipe"]["beerjson"]; disabled?: boolean }>();
const emit = defineEmits<{ sending: [boolean] }>();
const { hass, i18n } = useRecipeScreenUi();
const ingredients = props.recipe.ingredients;
const yeastTypes = new Set(["ale", "brett", "champagne", "kveik", "lager", "wheat", "wine"]);
const groups = [
  ["malt", ingredients.fermentable_additions?.filter((item) => item.type === "grain")],
  ["hop", ingredients.hop_additions],
  ["yeast", ingredients.culture_additions?.filter((item) => yeastTypes.has(item.type))],
] as const;
const decimal = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 17,
});
const rows = ref(
  groups.flatMap(([kind, items]) =>
    (items ?? []).flatMap(({ name, amount }) =>
      amount && amount.value > 0
        ? [
            {
              kind,
              name,
              unit: amount.unit,
              quantity: decimal.format(amount.value),
              selected: true,
            },
          ]
        : [],
    ),
  ),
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
const rowLabel = (row: (typeof rows.value)[number]) =>
  i18n.value.t(`ui.shopping.${row.kind}`, { name: row.name });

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
    <div v-for="(row, index) in rows" :key="index" class="row">
      <label>
        <input v-model="row.selected" type="checkbox" :disabled="sending" />
        {{ rowLabel(row) }}
      </label>
      <label>
        <input
          v-model="row.quantity"
          type="text"
          inputmode="decimal"
          :aria-label="`${i18n.t('ui.fields.amount')} — ${rowLabel(row)}`"
          :disabled="sending || !row.selected"
        />
        {{ quantityUnitLabel(i18n, row.unit) }}
      </label>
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
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 8px;
  margin-block: 8px;
}
input[inputmode="decimal"] {
  width: 5em;
}
</style>
