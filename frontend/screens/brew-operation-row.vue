<script setup lang="ts">
defineProps<{
  pressed: boolean;
  pending: boolean;
  disabled: boolean;
  label: string;
  status?: string;
  compact?: boolean;
}>();
defineEmits<{ toggle: [] }>();
</script>

<template>
  <button
    type="button"
    class="operation"
    :class="{ compact }"
    :aria-label="label"
    :aria-pressed="pressed"
    :aria-busy="pending"
    :aria-disabled="disabled"
    @click="!disabled && $emit('toggle')"
  >
    <span><slot /></span>
    <span class="indicator" aria-hidden="true">
      <ha-spinner v-if="pending" />
      <ha-icon v-else-if="pressed" icon="mdi:check" />
      <ha-icon v-else icon="mdi:checkbox-blank-outline" />
    </span>
  </button>
  <span class="status" role="status">{{ pending ? status : "" }}</span>
</template>

<style scoped>
.indicator ha-spinner {
  --ha-spinner-size: 24px;
}
.operation {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 24px;
  align-items: center;
  gap: var(--ha-space-3, 12px);
  width: 100%;
  min-height: 48px;
  padding: var(--ha-space-2, 8px) var(--ha-space-3, 12px);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius, 12px);
  text-align: start;
  font: inherit;
  color: var(--primary-text-color);
  background: transparent;
  cursor: pointer;
}
.operation[aria-disabled="true"] {
  cursor: default;
}
.operation[aria-pressed="true"] {
  background: var(--secondary-background-color);
}
.operation[aria-busy="true"] {
  border-color: var(--primary-color);
}
.operation.compact {
  gap: var(--ha-space-2, 8px);
  padding: 6px var(--ha-space-1, 4px);
  border: 0;
  background: transparent;
}
.compact .indicator {
  color: var(--secondary-text-color);
}
.compact[aria-pressed="true"] .indicator {
  color: var(--success-color, #388e3c);
}
.operation:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 2px;
}
.indicator {
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
}
.status {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
