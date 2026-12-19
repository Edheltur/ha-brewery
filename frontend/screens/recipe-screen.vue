<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import { useHaComponents, type HaComponentGroup } from "../ha-components";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  pending: boolean;
  inlinePending?: boolean;
  initialPending?: boolean;
  scrollReady?: boolean;
  title?: string;
  focusableTitle?: boolean;
  fillPanel?: boolean;
  failure?: CatalogFailure;
  canBack?: boolean;
  backDisabled?: boolean;
  backLabel?: string;
  blockActions?: boolean;
  retainContent?: boolean;
  requires?: readonly HaComponentGroup[];
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, available, i18n } = useRecipeScreenUi();
const host = useTemplateRef<HTMLElement>("host");
const { state: components } = useHaComponents(
  () => props.requires ?? [],
  () => hass.value,
  () => host.value,
);
const loading = computed(
  () => components.value === "loading" || (components.value === "ready" && props.pending),
);
const initial = computed(
  () =>
    i18n.value.status === "initial" ||
    components.value === "loading" ||
    (components.value === "ready" && props.initialPending),
);
</script>

<template>
  <section
    v-if="available || retainContent"
    ref="host"
    class="card"
    :class="{
      initial,
      'fill-panel': fillPanel && !initial,
      'brew-scroll-ready': !initial && components === 'ready' && scrollReady !== false,
    }"
    :aria-busy="initial || loading || i18n.status === 'switching'"
  >
    <ha-button
      v-if="canBack && i18n.status !== 'initial'"
      :disabled="backDisabled"
      appearance="plain"
      @click="emit('back')"
      >‹ {{ backLabel ?? i18n.t("ui.catalog.back") }}</ha-button
    >
    <div v-if="title && !initial" class="heading">
      <h2 :tabindex="focusableTitle ? -1 : undefined">{{ title }}</h2>
      <slot name="heading-action" />
    </div>
    <div v-if="!initial && components === 'ready'" class="screen-content" :inert="blockActions">
      <slot />
    </div>
    <div v-if="initial || (loading && !inlinePending)" role="status" class="status loading">
      <ha-spinner aria-hidden="true" />
      {{
        i18n.status === "initial"
          ? hass?.localize?.("ui.common.loading")
          : i18n.t("ui.states.loading")
      }}
    </div>
    <ha-alert v-if="!initial && failure" alert-type="error" role="alert" class="status">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <ha-alert v-if="components === 'error'" alert-type="error" role="alert" class="status">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>
    <slot v-if="!initial" name="after-status" />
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
.fill-panel {
  box-sizing: border-box;
  min-block-size: calc(100dvh - var(--header-height, 56px));
  display: flex;
  flex-direction: column;
}
.fill-panel > .screen-content {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.initial {
  box-sizing: border-box;
  min-height: 80vh;
  display: grid;
  grid-template-areas: "screen";
}
.initial > ha-button {
  grid-area: screen;
  place-self: start;
}
.initial > .loading {
  grid-area: screen;
  place-self: center;
}
.heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.heading :slotted(ha-icon-button) {
  flex: none;
}
h2 {
  min-width: 0;
  margin: 0;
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
