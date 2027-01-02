<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
const props = defineProps<{
  pressed: boolean;
  pending: boolean;
  disabled: boolean;
  label: string;
  accessibleLabel?: string;
  status?: string;
  compact?: boolean;
}>();
const emit = defineEmits<{ toggle: [] }>();

function toggle() {
  if (!props.disabled && !props.pending) emit("toggle");
}

function change(event: Event) {
  // HA toggles before change. Only the server snapshot can commit the fact.
  (event.currentTarget as HTMLElement & { checked: boolean }).checked = props.pressed;
  toggle();
}
const showPending = useDelayedPending(() => props.pending);
</script>

<template>
  <ha-checkbox
    class="operation"
    :class="{ compact, completed: pressed }"
    :aria-label="accessibleLabel ?? label"
    :checked.prop="pressed"
    :disabled.prop="disabled && !pending"
    :aria-busy="pending"
    :aria-disabled="disabled"
    @change="change"
    @keydown.enter.prevent="!$event.repeat && toggle()"
  >
    <span class="sr command-label">{{ label }}</span>
    <span aria-hidden="true"><slot /></span>
    <ha-spinner v-if="showPending" aria-hidden="true" />
  </ha-checkbox>
  <span class="sr" role="status">{{ pending ? status : "" }}</span>
</template>

<style scoped>
.operation {
  position: relative;
  display: block;
  --ha-checkbox-checked-background-color: var(--success-color, #388e3c);
  --ha-checkbox-checked-background-color-hover: var(--success-color, #388e3c);
  --ha-checkbox-size: 24px;
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius, 12px);
}
:where(ha-checkbox).operation::part(base) {
  flex-direction: row-reverse;
  width: 100%;
  min-height: 46px; /* 48px including the two host borders */
  box-sizing: border-box;
  gap: var(--ha-space-3, 12px);
  padding: var(--ha-space-2, 8px) var(--ha-space-3, 12px);
}
:where(ha-checkbox).operation::part(label) {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font: inherit;
  color: var(--primary-text-color);
}
:where(ha-checkbox).operation[aria-disabled="true"]::part(base) {
  cursor: default;
}
.operation.completed {
  background: var(--secondary-background-color);
}
.operation[aria-busy="true"] {
  border-color: var(--primary-color);
}
.operation.compact {
  border: 0;
  border-inline-end: 1px solid transparent;
  background: transparent;
}
:where(ha-checkbox).compact::part(base) {
  min-height: 48px;
  gap: var(--ha-space-2, 8px);
  padding: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
  padding-inline-end: var(--ha-space-3, 12px);
}
.operation ha-spinner {
  --ha-spinner-size: 24px;
  position: absolute;
  inset-inline-end: 0;
  margin-inline-end: var(--ha-space-3, 12px);
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
}
:where(ha-checkbox).operation[aria-busy="true"]::part(control) {
  border: none;
  background: none;
}
:where(ha-checkbox).operation[aria-busy="true"]::part(checked-icon) {
  visibility: hidden;
}
.sr {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
