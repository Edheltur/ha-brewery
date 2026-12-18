<script setup lang="ts">
import BrewOperationRow from "./brew-operation-row.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

defineProps<{
  icon: string;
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
      <ha-icon :icon="icon" aria-hidden="true" />
      <span class="addition-text">
        <span class="addition-main">
          <span class="addition-name">{{ label }}</span>
          <span v-if="amount" class="addition-amount">{{ amount }}</span>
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
  gap: 8px;
  overflow-wrap: anywhere;
}
.addition-text {
  display: grid;
  gap: 2px;
}
.addition-main {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  column-gap: 0.5em;
}
.addition-name {
  min-inline-size: 0;
  flex: 1 1 12ch;
}
.addition-amount {
  margin-inline-start: auto;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.addition-detail {
  font-size: 0.875em;
}
.addition-detail,
[aria-pressed="true"] .addition-name {
  color: var(--secondary-text-color);
}
</style>
