<script setup lang="ts">
import { useDelayedPending } from "./use-delayed-pending";
import { computed, useTemplateRef } from "vue";
import { useHaComponents, type HaComponentGroup } from "../ha/ha-components";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  pending: boolean;

  initialPending?: boolean;
  scrollReady?: boolean;
  title?: string;
  focusableTitle?: boolean;
  centerContent?: boolean;
  failure?: CatalogFailure;
  canBack?: boolean;
  backDisabled?: boolean;
  navigationTitle?: string;
  adaptiveHeader?: boolean;
  blockActions?: boolean;
  retainContent?: boolean;
  requires?: readonly HaComponentGroup[];
}>();
const emit = defineEmits<{ back: [] }>();
const { opening, hass, available, i18n, backDestination } = useRecipeScreenUi();
const backLabel = computed(() => {
  const destination = backDestination.value;
  return destination
    ? i18n.value.t(`ui.navigation.${destination}`)
    : i18n.value.t("brew.actions.back");
});
const backName = computed(() => {
  const destination = backDestination.value;
  return destination ? i18n.value.t(`ui.navigation.back_to_${destination}`) : backLabel.value;
});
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
const showLoader = useDelayedPending(() => initial.value);
</script>

<template>
  <ha-card
    v-if="available || retainContent"
    ref="host"
    class="card"
    :class="{
      initial,
      'adaptive-header': adaptiveHeader,
      'center-content': centerContent && !initial,
      'brew-scroll-ready': !initial && components === 'ready' && scrollReady !== false,
    }"
    :aria-busy="!!opening || initial || loading || i18n.status === 'switching'"
  >
    <div v-if="canBack && i18n.status !== 'initial'" class="navigation">
      <ha-button
        :accessibleLabel.prop="backName"
        :disabled.prop="backDisabled ?? false"
        appearance="plain"
        @click="emit('back')"
      >
        <ha-icon slot="start" icon="mdi:arrow-left" aria-hidden="true" />
        {{ backLabel }}
      </ha-button>
      <h2 v-if="navigationTitle && !initial">{{ navigationTitle }}</h2>
      <slot v-if="!initial && components === 'ready'" name="navigation-action" />
    </div>
    <div v-if="title && !initial" class="heading">
      <slot name="heading"><h2 :tabindex="focusableTitle ? -1 : undefined">{{ title }}</h2></slot>
      <slot v-if="components === 'ready'" name="navigation-action" />
    </div>
    <div v-if="!initial && components === 'ready'" class="screen-content" :inert="blockActions">
      <slot />
    </div>
    <div v-if="initial && showLoader" role="status" class="status loading">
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
  </ha-card>
</template>

<style scoped>
.card {
  padding: var(--ha-space-4, 16px);
  overflow-wrap: anywhere;
}
.center-content {
  display: flex;
  flex-direction: column;
}
.center-content > .screen-content {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.initial {
  box-sizing: border-box;
  min-block-size: 80vh;
  display: grid;
  grid-template-areas: "screen";
}
.initial > .navigation {
  grid-area: screen;
  place-self: start;
}
.initial > .loading {
  grid-area: screen;
  place-self: center;
}
.heading {
  margin-bottom: var(--ha-space-3, 12px);
}
.navigation {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.adaptive-header {
  container: recipe-header / inline-size;
}
.adaptive-header > :is(.navigation, .heading) {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--ha-space-2, 8px);
}
.adaptive-header > :is(.navigation, .heading) > h2 {
  flex: 1;
  overflow-wrap: anywhere;
}
.adaptive-header > .navigation > ha-button {
  flex: none;
  --ha-button-height: 44px;
}
.adaptive-header > .navigation > ha-button::part(base) {
  min-inline-size: 44px;
}

@container recipe-header (inline-size < 440px) {
  .navigation > ha-button::part(base) {
    inline-size: 44px;
    padding-inline: 0;
  }
  .navigation > ha-button > ha-icon {
    margin-inline-end: 0;
  }

  .navigation > ha-button::part(label) {
    display: none;
  }
}

h2,
.heading :slotted(h2) {
  min-width: 0;
  margin: 0;
  font-size: max(var(--ha-font-size-xl, 20px), var(--ha-font-size-m, 14px));
}
.status {
  margin-block: var(--ha-space-3, 12px);
}
code {
  display: block;
}
.status ha-spinner {
  vertical-align: middle;
}
</style>
