<script setup lang="ts">
import { computed } from "vue";
import {
  ingredientAppearance,
  type IngredientColor,
  type IngredientKind,
} from "./ingredient-appearance";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  kind: IngredientKind;
  color?: IngredientColor;
  label?: string;
  slot?: string;
}>();
const ui = useRecipeScreenUi();
const appearance = computed(() =>
  ingredientAppearance(props.kind, ui?.dark.value ?? false, props.color),
);
</script>

<template>
  <ha-icon
    :slot="slot"
    :icon="appearance.icon"
    :style="{ '--ingredient-color': appearance.color }"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : true"
    :title="label"
  />
</template>

<style scoped>
ha-icon {
  /* ha-lint-disable-next-line ha-colors -- Ingredient icon follows the ingredient and SRM palette. */
  color: var(--ingredient-color);
}
</style>
