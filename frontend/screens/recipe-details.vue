<script setup lang="ts">
import { computed, shallowRef, watch } from "vue";
import { useHaComponents } from "../ha-components";
import { catalogError, recipeCatalog } from "../recipe-catalog-api";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  id: string;
  canBack: boolean;
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, i18n, button } = useRecipeScreenUi();
const { has } = useHaComponents(["ha-list-base", "ha-list-item-base"]);
const ingredientList = computed(() => has("ha-list-base") && has("ha-list-item-base"));

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const load = shallowRef<Load>({ phase: "idle" });

watch(
  [() => Boolean(hass.value), () => props.id],
  ([enabled], _, onCleanup) => {
    if (!enabled) return;
    onCleanup(() => (load.value = { phase: "idle" }));
    void loadRecipe();
  },
  { immediate: true, flush: "sync" },
);

async function loadRecipe() {
  const client = hass.value;
  if (!client) return;

  const request = { phase: "loading" } as const;
  load.value = request;
  try {
    const recipe = await recipeCatalog(client).get(props.id);
    if (load.value === request) load.value = { phase: "ready", recipe };
  } catch (error) {
    if (load.value !== request) return;
    const failure = await catalogError(hass.value, error);
    if (load.value === request) load.value = { phase: "failed", failure };
  }
}
</script>

<template>
  <RecipeScreen
    :pending="load.phase === 'loading'"
    :failure="load.phase === 'failed' ? load.failure : undefined"
    :can-back="canBack"
    @back="emit('back')"
  >
    <RecipeIngredients
      v-if="load.phase === 'ready' && hass"
      :recipe="load.recipe.recipe.beerjson"
      :style-ranges="load.recipe.style_ranges"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
      :lists="ingredientList"
    />
    <template #after-status>
      <component :is="button" v-if="load.phase === 'failed'" @click="loadRecipe">
        {{ i18n.t("ui.actions.retry") }}
      </component>
    </template>
  </RecipeScreen>
</template>
