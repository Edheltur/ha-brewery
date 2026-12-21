<script setup lang="ts">
defineProps<{
  severity: "info" | "success" | "warning" | "error";
  inline?: boolean;
  icon?: string;
  quiet?: boolean;
  code?: string;
  description?: string;
}>();

const icons = {
  info: "mdi:information-outline",
  success: "mdi:check-circle-outline",
  warning: "mdi:alert-outline",
  error: "mdi:alert-circle-outline",
};
</script>

<template>
  <component
    :is="inline ? 'span' : 'p'"
    class="message"
    v-bind="{ 'data-code': code }"
    :class="[severity, { inline }]"
    :role="quiet ? undefined : severity === 'error' ? 'alert' : 'status'"
  >
    <ha-icon :icon="icon ?? icons[severity]" aria-hidden="true" />
    <span :aria-hidden="description ? true : undefined"><slot /></span>
    <span v-if="description" class="accessible">{{ description }}</span>
  </component>
</template>

<style scoped>
.message {
  display: flex;
  align-items: flex-start;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-2, 8px);
  color: var(--primary-text-color);
  overflow-wrap: anywhere;
}
.message.inline {
  gap: var(--ha-space-1, 4px);
  margin: 0;
}
.accessible {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
ha-icon {
  flex: none;
  --mdc-icon-size: 20px;
}
.info ha-icon {
  color: var(--secondary-text-color);
}
.success ha-icon {
  color: var(--success-color, #388e3c);
}
.warning ha-icon {
  color: var(--warning-color, #b85f00);
}
.error ha-icon {
  color: var(--error-color, #c62828);
}
</style>
