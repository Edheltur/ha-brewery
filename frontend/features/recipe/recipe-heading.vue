<script setup lang="ts">
import type { RecipeResult } from "../../websocket/models.jsonschema";
import RecipeGlass from "./recipe-glass.vue";
import { colorSwatch } from "./recipe-color";

defineProps<{ glass?: RecipeResult["glass"]; color?: { unit: string; value: number } }>();
</script>
<template>
  <div class="recipe-heading">
    <RecipeGlass :glass="glass ?? 'pint'" :fill="color && colorSwatch(color)" />
    <div><slot /></div>
  </div>
</template>
<style scoped>
.recipe-heading {
  display: flex;
  align-items: flex-start;
  gap: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
  color: var(--primary-text-color);
}
svg {
  flex: none;
}
.recipe-heading > div {
  min-width: 0;
}
</style>
