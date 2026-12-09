<script setup lang="ts">
import { computed, onScopeDispose, ref, useTemplateRef, watch } from "vue";
import { useStore } from "@nanostores/vue";
import { onSet } from "nanostores";
import type { CardNavigation } from "./card-navigation";
import type { HomeAssistant } from "./websocket/home-assistant";
import BrewScreen from "./screens/brew-screen.vue";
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

const deleteUncertain = ref(false);
watch(
  () => screen.value.name,
  (name) => {
    if (name !== "catalog") deleteUncertain.value = false;
  },
);
function returnToCatalog(uncertain = false) {
  deleteUncertain.value = uncertain;
  navigation.replace({ name: "catalog" });
}

provideRecipeScreenUi(() => props.hass);
</script>

<template>
  <KeepAlive>
    <RecipeCatalog
      v-if="screen.name === 'catalog'"
      :delete-uncertain="deleteUncertain"
      @import="navigation.push({ name: 'import' })"
      @open="(id) => navigation.push({ name: 'recipe', id })"
      @open-batch="(recipeId, batchId) => navigation.openPlanning(recipeId, batchId)"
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
    :deletion="navigation.deletion(screen)"
    :key="current.key"
    @plan="screen.name === 'recipe' && navigation.openPlanning(screen.id)"
    :can-back="current.canBack"
    @back="back()"
    @catalog="returnToCatalog"
  />
  <BatchPlanning
    v-else-if="screen.name === 'planning'"
    ref="active"
    :key="`${current.key}:${screen.batchId ?? ''}`"
    :recipe-id="screen.recipeId"
    :creation="navigation.creation(current.key, screen)"
    :batch-id="screen.batchId"
    :recipe-creation="
      screen.batchId ? navigation.recipeCreation(screen.batchId, current.key) : undefined
    "
    :deletion="navigation.deletion(screen)"
    :can-back="current.canBack"
    @back="back()"
    @catalog="returnToCatalog"
    @open-brew="(batchId) => navigation.push({ name: 'brew', batchId })"
  />
  <BrewScreen
    v-else-if="screen.name === 'brew' || screen.name === 'journal'"
    ref="active"
    :key="current.key"
    :batch-id="screen.batchId"
    :recipe-creation="navigation.recipeCreation(screen.batchId, current.key)"
    :journal="screen.name === 'journal'"
    :can-back="current.canBack"
    @back="back()"
    @open-journal="(batchId) => navigation.push({ name: 'journal', batchId })"
  />
</template>
