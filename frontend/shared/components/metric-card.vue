<script setup lang="ts">
defineProps<{ label: string | undefined; value?: string; accessibleLabel?: string }>();
</script>

<template>
  <div class="metric-card">
    <dt :aria-label="accessibleLabel">{{ label }}</dt>
    <dd><slot>{{ value }}</slot></dd>
    <dd v-if="$slots.hint" class="hint"><slot name="hint" /></dd>
  </div>
</template>

<style scoped>
.metric-card {
  padding: var(--ha-space-2, 8px);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  overflow-wrap: anywhere;
}
dt {
  font-weight: 500;
}
.metric-card dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
dd:first-of-type {
  font-size: max(var(--ha-font-size-xl, 20px), var(--ha-font-size-m, 14px));
}
.hint {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
</style>
