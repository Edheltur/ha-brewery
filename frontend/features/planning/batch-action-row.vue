<script setup lang="ts">
defineSlots<{
  primary?(): unknown;
  more?(): unknown;
}>();
</script>

<template>
  <div v-if="$slots.primary || $slots.more" class="batch-actions">
    <slot name="primary" />
    <slot name="more" />
  </div>
</template>

<style scoped>
.batch-actions {
  display: grid;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
}
</style>
