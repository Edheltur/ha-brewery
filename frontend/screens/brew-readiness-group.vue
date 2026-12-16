<script setup lang="ts">
import { useTemplateRef, watch } from "vue";
import BrewOperationRow from "./brew-operation-row.vue";

const props = defineProps<{
  label: string;
  checked: boolean;
  pending: boolean;
  disabled: boolean;
  status?: string;
}>();
defineEmits<{ toggle: [] }>();
const group = useTemplateRef<HTMLElementTagNameMap["ha-expansion-panel"]>("group");
watch(
  () => props.checked,
  (checked) => {
    if (checked && group.value?.expanded) {
      group.value.expanded = false;
      group.value.shadowRoot?.querySelector<HTMLElement>('[part="summary"]')?.focus();
    }
  },
);
</script>

<template>
  <ha-expansion-panel ref="group" outlined :header="label">
    <ha-icon
      slot="leading-icon"
      :icon="checked ? 'mdi:check-circle-outline' : 'mdi:circle-outline'"
      aria-hidden="true"
    />
    <div class="content">
      <slot />
      <BrewOperationRow
        :label="label"
        :pressed="checked"
        :pending="pending"
        :disabled="disabled"
        :status="status"
        @toggle="$emit('toggle')"
        >{{ label }}</BrewOperationRow
      >
    </div>
  </ha-expansion-panel>
</template>

<style scoped>
.content {
  display: grid;
  gap: 8px;
  padding: 0 12px 12px;
}
</style>
