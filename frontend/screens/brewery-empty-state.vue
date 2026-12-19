<script setup lang="ts">
defineProps<{
  icon: string;
  heading?: string;
  description?: string;
  section?: boolean;
  panel?: boolean;
}>();
</script>

<template>
  <!-- Core 2026.11.0 does not register ha-empty-state on a clean Lovelace view. -->
  <div class="empty-state" :class="{ 'panel-empty-state': panel }">
    <div class="content">
      <ha-icon :icon="icon" aria-hidden="true" />
      <component :is="section ? 'h3' : 'h2'" class="empty-heading" tabindex="-1">
        {{ heading }}
      </component>
      <p>{{ description }}</p>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.empty-state {
  display: grid;
  place-items: center;
  text-align: center;
}
.panel-empty-state {
  min-block-size: calc(100dvh - var(--header-height, 56px) - 32px);
}
.content {
  display: grid;
  justify-items: center;
  gap: var(--ha-space-3, 12px);
  max-inline-size: 500px;
  min-inline-size: 0;
  padding-block: var(--ha-space-4, 16px);
}
ha-icon {
  --mdc-icon-size: 64px;
  color: var(--secondary-text-color);
}
.empty-heading {
  margin: 0;
  font-size: 1.125em;
}
p {
  margin: 0;
  color: var(--secondary-text-color);
}
</style>
