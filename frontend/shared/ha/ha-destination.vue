<script setup lang="ts">
import { useRecipeScreenUi } from "../components/recipe-screen-ui";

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
    class="brewery-button-wrap brewery-button-wrap-roomy ha-destination"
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
}
ha-button::part(label) {
  text-align: start;
}
.success {
  color: var(--success-color);
}
</style>
