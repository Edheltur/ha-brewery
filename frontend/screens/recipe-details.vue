<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError } from "../websocket/home-assistant";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeShopping from "./recipe-shopping.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  id: string;
  canBack: boolean;
}>();
const emit = defineEmits<{ back: [] }>();
const { hass, i18n } = useRecipeScreenUi();

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const sending = ref(false);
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
    const failure = await breweryWsError(hass.value, error);
    if (load.value === request) load.value = { phase: "failed", failure };
  }
}
</script>

<template>
  <RecipeScreen
    :requires="['lists']"
    :pending="load.phase === 'loading'"
    :failure="load.phase === 'failed' ? load.failure : undefined"
    :can-back="canBack"
    :back-disabled="sending"
    @back="emit('back')"
  >
    <RecipeIngredients
      v-if="load.phase === 'ready' && hass"
      :recipe="load.recipe.recipe.beerjson"
      :style-ranges="load.recipe.style_ranges"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
    />
    <RecipeShopping
      v-if="load.phase === 'ready'"
      :recipe="load.recipe.recipe.beerjson"
      @sending="sending = $event"
    />
    <template #after-status>
      <ha-button v-if="load.phase === 'failed'" @click="loadRecipe">
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </template>
  </RecipeScreen>
</template>
