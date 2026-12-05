<script setup lang="ts">
import { useHaComponents } from "../ha-components";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

defineProps<{
  pending: boolean;
  title?: string;
  failure?: CatalogFailure;
  canBack?: boolean;
  backDisabled?: boolean;
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const { ready } = useHaComponents(
  "ha-button",
  "ha-alert",
  "ha-spinner",
  "ha-list-base",
  "ha-list-item-base",
  "ha-list-item-button",
);
</script>

<template>
  <section
    v-if="hass && i18n.status !== 'initial'"
    class="card"
    :aria-busy="!ready || pending || i18n.status === 'switching'"
  >
    <ha-button
      v-if="ready && canBack"
      :disabled="backDisabled"
      appearance="plain"
      @click="emit('back')"
      >‹ {{ i18n.t("ui.catalog.back") }}</ha-button
    >
    <h2 v-if="title">{{ title }}</h2>
    <slot v-if="ready" />
    <div v-if="!ready || pending" role="status" class="status">
      <ha-spinner v-if="ready" aria-hidden="true" />
      {{ i18n.t("ui.states.loading") }}
    </div>
    <ha-alert v-if="ready && failure" alert-type="error" role="alert" class="status">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <slot v-if="ready" name="after-status" />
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
