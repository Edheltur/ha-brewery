<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { HomeAssistant } from "../brewery-card";
import { catalogError, recipeCatalog } from "../recipe-catalog-api";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import type { CatalogFailure, RecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{
  hass?: HomeAssistant;
  ui: RecipeScreenUi;
  id: string;
  canBack: boolean;
}>();
const emit = defineEmits<{ back: [] }>();
const { i18n, t, button, has } = props.ui;
const ingredientList = computed(() => has("ha-list-base") && has("ha-list-item-base"));

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const load = shallowRef<Load>({ phase: "idle" });
const retry = ref(0);

watch(
  [() => Boolean(props.hass), retry],
  async ([enabled], _, onCleanup) => {
    const hass = props.hass;
    if (!enabled || !hass) {
      load.value = { phase: "idle" };
      return;
    }
    let current = true;
    onCleanup(() => (current = false));
    load.value = { phase: "loading" };
    try {
      const recipe = await recipeCatalog(hass).get(props.id);
      if (current) load.value = { phase: "ready", recipe };
    } catch (error) {
      if (!current) return;
      const failure = await catalogError(props.hass, error);
      if (current) load.value = { phase: "failed", failure };
    }
  },
  { immediate: true, flush: "sync" },
);
</script>

<template>
  <RecipeScreen
    :ui="ui"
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
      <component :is="button" v-if="load.phase === 'failed'" @click="retry++">
        {{ t("ui.actions.retry") }}
      </component>
    </template>
  </RecipeScreen>
</template>
