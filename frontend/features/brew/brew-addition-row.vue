<script setup lang="ts">
import IngredientIcon from "../recipe/ingredient-icon.vue";
import type { IngredientColor, IngredientKind } from "../recipe/ingredient-appearance";
import { computed } from "vue";
import BrewOperationRow from "./brew-operation-row.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  kind: IngredientKind;
  color?: IngredientColor;
  label: string;
  accessibleLabel?: string;
  amount?: string;
  detail?: string;
  pressed: boolean;
  pending: boolean;
  disabled: boolean;
}>();
defineEmits<{ toggle: [] }>();
const { i18n } = useRecipeScreenUi();

// The formatted quantity separates its number and unit with a space.
const amountParts = computed(() => {
  const match = props.amount?.match(/^(.*)(\p{Decimal_Number} .+)$/u);
  return match ? { prefix: match[1], end: match[2] } : { prefix: props.amount };
});
</script>

<template>
  <BrewOperationRow
    :label="accessibleLabel ?? [label, amount, detail].filter(Boolean).join(' · ')"
    compact
    :pressed="pressed"
    :pending="pending"
    :disabled="disabled"
    :status="i18n.t('ui.states.loading')"
    @toggle="$emit('toggle')"
  >
    <span class="addition-content">
      <IngredientIcon :kind="kind" :color="color" />
      <span class="addition-text">
        <span class="addition-main">
          <span class="addition-name">{{ label }}</span>
          <span v-if="amount" class="addition-amount"
            >{{ amountParts.prefix
            }}<span v-if="amountParts.end" class="amount-end">{{ amountParts.end }}</span></span
          >
        </span>
        <small v-if="detail" class="addition-detail">{{ detail }}</small>
      </span>
    </span>
  </BrewOperationRow>
</template>

<style scoped>
.addition-content {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  align-items: start;
  gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.addition-text {
  display: grid;
  gap: calc(var(--ha-space-1, 4px) / 2);
}
.addition-main {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  column-gap: var(--ha-space-2, 8px);
}
.addition-name {
  min-inline-size: 0;
  flex: 1 1 12ch;
}
.addition-amount {
  margin-inline-start: auto;
  min-inline-size: 0;
  max-inline-size: 100%;
  text-align: end;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.amount-end {
  white-space: nowrap;
}
.addition-detail {
  font-size: var(--ha-font-size-s, 12px);
}
.addition-detail,
.completed .addition-name {
  color: var(--secondary-text-color);
}
</style>
