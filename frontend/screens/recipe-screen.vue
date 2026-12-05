<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import { useHaComponents, type HaComponentGroup } from "../ha-components";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  pending: boolean;
  title?: string;
  failure?: CatalogFailure;
  canBack?: boolean;
  backDisabled?: boolean;
  requires?: readonly HaComponentGroup[];
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const host = useTemplateRef<HTMLElement>("host");
const { state: components } = useHaComponents(
  () => props.requires ?? [],
  () => hass.value,
  () => host.value,
);
const loading = computed(
  () => components.value === "loading" || (components.value === "ready" && props.pending),
);
</script>

<template>
  <section
    v-if="hass && i18n.status !== 'initial'"
    ref="host"
    class="card"
    :aria-busy="loading || i18n.status === 'switching'"
  >
    <ha-button v-if="canBack" :disabled="backDisabled" appearance="plain" @click="emit('back')"
      >‹ {{ i18n.t("ui.catalog.back") }}</ha-button
    >
    <h2 v-if="title">{{ title }}</h2>
    <slot v-if="components === 'ready'" />
    <div v-if="loading" role="status" class="status">
      <ha-spinner aria-hidden="true" />
      {{ i18n.t("ui.states.loading") }}
    </div>
    <ha-alert v-if="failure" alert-type="error" role="alert" class="status">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <ha-alert v-if="components === 'error'" alert-type="error" role="alert" class="status">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>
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
