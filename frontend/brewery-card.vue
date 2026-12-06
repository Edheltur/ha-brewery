<script setup lang="ts">
import { computed, onScopeDispose, useTemplateRef } from "vue";
import { useStore } from "@nanostores/vue";
import { onSet } from "nanostores";
import type { CardNavigation } from "./card-navigation";
import type { HomeAssistant } from "./websocket/home-assistant";
import BatchPlanning from "./screens/batch-planning.vue";
import RecipeCatalog from "./screens/recipe-catalog.vue";
import RecipeDetails from "./screens/recipe-details.vue";
import RecipeImport from "./screens/recipe-import.vue";
import { provideRecipeScreenUi } from "./screens/recipe-screen-ui";

const props = defineProps<{ hass?: HomeAssistant; navigation: CardNavigation; back: () => void }>();
const { navigation } = props;
const current = useStore(navigation.state);
const screen = computed(() => current.value.screen);
const active = useTemplateRef<{ pending: boolean }>("active");
onScopeDispose(
  onSet(navigation.state, ({ newValue, abort }) => {
    if (newValue.key !== navigation.state.get().key && active.value?.pending) abort();
  }),
);

const recentBatch = computed(() => {
  const showing = screen.value;
  const plan = current.value.entries.findLast(
    ({ screen }) =>
      showing.name === "recipe" &&
      screen.name === "planning" &&
      screen.recipeId === showing.id &&
      screen.batchId,
  )?.screen;
  return plan?.name === "planning" ? plan.batchId : undefined;
});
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
    ref="active"
    :key="current.key"
    :can-back="current.canBack"
    @back="back()"
    @imported="(id) => navigation.replace({ name: 'recipe', id })"
  />
  <RecipeDetails
    v-else-if="screen.name === 'recipe'"
    ref="active"
    :id="screen.id"
    :recent-batch="recentBatch"
    :key="current.key"
    @plan="(batchId) => screen.name === 'recipe' && navigation.openPlanning(screen.id, batchId)"
    :can-back="current.canBack"
    @back="back()"
  />
  <BatchPlanning
    v-else-if="screen.name === 'planning'"
    ref="active"
    :key="`${current.key}:${screen.batchId ?? ''}`"
    :recipe-id="screen.recipeId"
    :creation="navigation.creation(current.key, screen)"
    :batch-id="screen.batchId"
    :can-back="current.canBack"
    @back="back()"
  />
</template>
