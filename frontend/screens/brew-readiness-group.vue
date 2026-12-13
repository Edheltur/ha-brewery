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
const group = useTemplateRef<HTMLDetailsElement>("group");
watch(
  () => props.checked,
  (checked) => {
    if (checked && group.value?.open) {
      group.value.open = false;
      group.value.querySelector("summary")?.focus();
    }
  },
);
</script>

<template>
  <details ref="group">
    <summary>
      <ha-icon
        :icon="checked ? 'mdi:check-circle-outline' : 'mdi:circle-outline'"
        aria-hidden="true"
      />
      {{ label }}
    </summary>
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
  </details>
</template>

<style scoped>
details {
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius, 12px);
}
summary {
  min-height: 48px;
  align-content: center;
  padding-inline: 12px;
  cursor: pointer;
}
summary ha-icon {
  margin-inline: 4px;
  vertical-align: middle;
}
.content {
  display: grid;
  gap: 8px;
  padding: 0 12px 12px;
}
</style>
