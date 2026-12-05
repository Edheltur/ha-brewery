<script setup lang="ts">
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

defineProps<{
  pending: boolean;
  title?: string;
  failure?: CatalogFailure;
  canBack?: boolean;
  backDisabled?: boolean;
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, i18n, button, has } = useRecipeScreenUi();
</script>

<template>
  <section
    v-if="hass && i18n.status !== 'initial'"
    class="card"
    :aria-busy="pending || i18n.status === 'switching'"
  >
    <component
      :is="button"
      v-if="canBack"
      :disabled="backDisabled"
      appearance="plain"
      @click="emit('back')"
      >‹ {{ i18n.t("ui.catalog.back") }}</component
    >
    <h2 v-if="title">{{ title }}</h2>
    <slot />
    <div v-if="pending" role="status" class="status">
      <component :is="'ha-spinner'" v-if="has('ha-spinner')" aria-hidden="true" />
      {{ i18n.t("ui.states.loading") }}
    </div>
    <component
      :is="has('ha-alert') ? 'ha-alert' : 'div'"
      v-if="failure"
      alert-type="error"
      role="alert"
      class="status"
    >
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </component>
    <slot name="after-status" />
  </section>
</template>

<style scoped>
.card {
  padding: 16px;
  color: var(--primary-text-color);
  background: var(--ha-card-background, var(--card-background-color));
  border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
  border-radius: var(--ha-card-border-radius, 12px);
  overflow-wrap: anywhere;
}
h2 {
  margin: 0 0 12px;
  font-size: 1.25rem;
}
.card :deep(button) {
  min-height: 44px;
  font: inherit;
  color: inherit;
}
.status {
  margin-block: 12px;
}
code {
  display: block;
}
.status ha-spinner {
  vertical-align: middle;
}
</style>
