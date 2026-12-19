<script setup lang="ts">
import { useRecipeScreenUi } from "./recipe-screen-ui";

defineProps<{ primary?: boolean }>();
const emit = defineEmits<{ click: [] }>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
  <ha-button
    class="catalog-import-action"
    :appearance="primary ? 'filled' : 'plain'"
    :variant="primary ? 'brand' : undefined"
    :accessible-label="i18n.t('ui.catalog.import_recipe')"
    @click="emit('click')"
  >
    <ha-icon slot="start" icon="mdi:import" aria-hidden="true" />
    {{ i18n.t(primary ? "ui.catalog.import_recipe" : "ui.catalog.import_short") }}
  </ha-button>
</template>

<style scoped>
ha-button {
  max-inline-size: 100%;
  --ha-button-height: 44px;
}
ha-button::part(button) {
  min-block-size: 44px;
  white-space: normal;
}
</style>
