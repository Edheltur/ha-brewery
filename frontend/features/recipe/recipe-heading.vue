<script setup lang="ts">
import type { RecipeResult } from "../../websocket/models.jsonschema";
import RecipeGlass from "./recipe-glass.vue";
import { colorSwatch } from "./recipe-color";

defineProps<{
  glass?: RecipeResult["glass"];
  carbonated?: boolean;
  color?: { unit: string; value: number };
}>();
</script>
<template>
  <div class="recipe-heading">
    <RecipeGlass
      :glass="glass ?? 'pint'"
      :carbonated="carbonated"
      :fill="color && colorSwatch(color)"
    />
    <div><slot /></div>
  </div>
</template>
<style scoped>
.recipe-heading {
  display: flex;
  align-items: center;
  gap: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
  color: var(--primary-text-color);
}
:slotted(h2),
:slotted(h3) {
  margin: 0;
}
:slotted(h2) {
  font-size: max(var(--ha-font-size-xl, 20px), var(--ha-font-size-m, 14px));
}
svg {
  flex: none;
}
.recipe-heading > div {
  min-width: 0;
}
</style>
