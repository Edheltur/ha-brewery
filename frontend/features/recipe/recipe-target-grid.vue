<script setup lang="ts">
defineProps<{ kind: "density" | "other" }>();
</script>

<template>
  <dl class="target-group" :class="kind">
    <slot />
  </dl>
</template>

<style scoped>
.target-group {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(var(--target-width), 100%), 1fr));
  gap: var(--ha-space-2, 8px);
  margin: 0;
  overflow-wrap: anywhere;
}
.density {
  --target-width: 8em;
}
.other {
  --target-width: 5.5em;
}
.target-group + .target-group {
  border-block-start: 1px solid var(--divider-color, currentColor);
  margin-block-start: var(--ha-space-2, 8px);
  padding-block-start: var(--ha-space-2, 8px);
}
</style>
