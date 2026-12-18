<script setup lang="ts">
defineProps<{ severity: "info" | "warning" | "error" }>();

const icons = {
  info: "mdi:information-outline",
  warning: "mdi:alert-outline",
  error: "mdi:alert-circle-outline",
};
</script>

<template>
  <p :class="severity" :role="severity === 'error' ? 'alert' : 'status'">
    <ha-icon :icon="icons[severity]" aria-hidden="true" />
    <span><slot /></span>
  </p>
</template>

<style scoped>
p {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-block: 0.5em;
  color: var(--primary-text-color);
  overflow-wrap: anywhere;
}
ha-icon {
  flex: none;
  --mdc-icon-size: 20px;
}
.info ha-icon {
  color: var(--secondary-text-color);
}
.warning ha-icon {
  color: var(--warning-color, #b85f00);
}
.error ha-icon {
  color: var(--error-color, #c62828);
}
</style>
