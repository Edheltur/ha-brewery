<template>
  <dl class="metric-grid">
    <slot />
  </dl>
</template>

<style scoped>
.metric-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
}
</style>
