<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import BrewOperationRow from "./brew-operation-row.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  label: string;
  checked: boolean;
  pending: boolean;
  disabled: boolean;
  status?: string;
}>();
defineEmits<{ toggle: [] }>();
const { i18n } = useRecipeScreenUi();
const action = computed(() =>
  i18n.value.t(
    props.checked ? "brew.preparation.clear_readiness" : "brew.preparation.confirm_readiness",
  ),
);
const group = useTemplateRef<HTMLElementTagNameMap["ha-expansion-panel"]>("group");
watch(
  () => props.checked,
  (checked) => {
    if (checked && group.value?.expanded) {
      const panel = group.value;
      const root = panel.getRootNode() as Document | ShadowRoot;
      const returnFocus = root.activeElement === panel.querySelector(".operation");
      panel.expanded = false;
      if (returnFocus) panel.shadowRoot?.querySelector<HTMLElement>('[part="summary"]')?.focus();
    }
  },
);
</script>

<template>
  <ha-expansion-panel ref="group" :header="label">
    <ha-icon
      slot="leading-icon"
      :icon="checked ? 'mdi:check-circle-outline' : 'mdi:circle-outline'"
      aria-hidden="true"
    />
    <div class="content">
      <slot />
      <BrewOperationRow
        :label="`${action} · ${label}`"
        :pressed="checked"
        :pending="pending"
        :disabled="disabled"
        :status="status"
        @toggle="$emit('toggle')"
        >{{ action }}</BrewOperationRow
      >
    </div>
  </ha-expansion-panel>
</template>

<style scoped>
.content {
  display: grid;
  gap: 0.375rem;
  padding: 0 0.25rem 0.25rem;
}
ha-expansion-panel {
  --expansion-panel-content-padding: 0;
  border-block-end: 1px solid var(--divider-color);
}
.content :deep(.operation) {
  border-color: transparent;
  padding-inline: 0.25rem;
  overflow-wrap: anywhere;
}
.content :deep(.operation[aria-busy="true"]) {
  border-color: var(--primary-color);
}
</style>
