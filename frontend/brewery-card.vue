<script setup lang="ts">
import { computed, reactive } from "vue";
import { useStore } from "@nanostores/vue";
import { createNavigation } from "@ha-brewery/navigation";
import type { HomeAssistant } from "./websocket/home-assistant";
import BatchPlanning from "./screens/batch-planning.vue";
import RecipeCatalog from "./screens/recipe-catalog.vue";
import RecipeDetails from "./screens/recipe-details.vue";
import RecipeImport from "./screens/recipe-import.vue";
import { provideRecipeScreenUi } from "./screens/recipe-screen-ui";

const props = defineProps<{ hass?: HomeAssistant }>();

type Screen =
  | { name: "catalog" }
  | { name: "import" }
  | { name: "recipe"; id: string }
  | { name: "planning"; recipeId: string; batchId?: string };
const recentBatches = reactive(new Map<string, string>());
const navigation = createNavigation<Screen>({ name: "catalog" });
const current = useStore(navigation.state);
const screen = computed(() => current.value.screen);
provideRecipeScreenUi(() => props.hass);
</script>

<template>
  <KeepAlive>
    <RecipeCatalog
      v-if="screen.name === 'catalog'"
      @import="navigation.push({ name: 'import' })"
      @open="(id) => navigation.push({ name: 'recipe', id })"
    />
  </KeepAlive>
  <RecipeImport
    v-if="screen.name === 'import'"
    :can-back="current.canBack"
    @back="navigation.back()"
    @imported="(id) => navigation.replace({ name: 'recipe', id })"
  />
  <RecipeDetails
    v-else-if="screen.name === 'recipe'"
    :id="screen.id"
    :recent-batch="recentBatches.get(screen.id)"
    @plan="
      (batchId) =>
        screen.name === 'recipe' &&
        navigation.push({ name: 'planning', recipeId: screen.id, batchId })
    "
    :can-back="current.canBack"
    @back="navigation.back()"
  />
  <BatchPlanning
    v-else-if="screen.name === 'planning'"
    :recipe-id="screen.recipeId"
    :batch-id="screen.batchId"
    :can-back="current.canBack"
    @created="(id) => screen.name === 'planning' && recentBatches.set(screen.recipeId, id)"
    @back="navigation.back()"
  />
</template>
