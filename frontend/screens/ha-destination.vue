<script setup lang="ts">
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ path: string; icon: string; success?: boolean }>();
const { onlineContext } = useRecipeScreenUi();

function open() {
  if (!onlineContext.value) return;
  window.history.pushState(null, "", props.path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
}
</script>

<template>
  <ha-button
    type="button"
    appearance="plain"
    :disabled.prop="!onlineContext"
    class="ha-destination"
    @click="open"
  >
    <ha-icon slot="start" :class="{ success }" :icon="icon" aria-hidden="true" />
    <slot />
    <ha-icon slot="end" icon="mdi:chevron-right" aria-hidden="true" />
  </ha-button>
</template>

<style scoped>
ha-button {
  max-inline-size: 100%;
  min-inline-size: 0;
  --ha-button-height: 44px;
}
ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;
  line-height: 1.25;
}
.success {
  color: var(--success-color);
}
</style>
