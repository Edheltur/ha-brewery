<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "@nanostores/vue";
import { createNavigation } from "@ha-brewery/navigation";
import type { HomeAssistant } from "./websocket/home-assistant";
import RecipeCatalog from "./screens/recipe-catalog.vue";
import RecipeDetails from "./screens/recipe-details.vue";
import RecipeImport from "./screens/recipe-import.vue";
import { provideRecipeScreenUi } from "./screens/recipe-screen-ui";

const props = defineProps<{ hass?: HomeAssistant }>();

type Screen = { name: "catalog" } | { name: "import" } | { name: "recipe"; id: string };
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
    :can-back="current.canBack"
    @back="navigation.back()"
  />
</template>
