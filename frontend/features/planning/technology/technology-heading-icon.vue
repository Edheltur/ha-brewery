<script setup lang="ts">
import { computed } from "vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { seriesColor } from "../../brew/brew-stage-appearance";
import { ingredientAppearance } from "../../recipe/ingredient-appearance";

const props = defineProps<{
  slot?: string;
  kind: "water" | "malt" | "miscellaneous" | "cooling" | "hop" | "tasks" | "process";
}>();
const { dark } = useRecipeScreenUi();
const neutralColor = "var(--secondary-text-color)";
const appearance = computed(() => {
  switch (props.kind) {
    case "process":
      return { icon: "mdi:beaker-outline", color: neutralColor };
    case "tasks":
      return { icon: "mdi:clipboard-list-outline", color: neutralColor };
    case "cooling":
      return { icon: "mdi:snowflake", color: seriesColor("temperature", dark.value) };
    default:
      return ingredientAppearance(props.kind, dark.value);
  }
});
</script>

<template>
  <ha-icon
    :slot="slot"
    :icon="appearance.icon"
    :style="{ '--technology-icon-color': appearance.color }"
    aria-hidden="true"
  />
</template>

<style scoped>
ha-icon {
  /* ha-lint-disable-next-line ha-colors -- Reuse the ingredient and stage icon palettes. */
  color: var(--technology-icon-color);
  display: block;
  flex: none;
  inline-size: 24px;
  block-size: 24px;
  --mdc-icon-size: 24px;
}
</style>
