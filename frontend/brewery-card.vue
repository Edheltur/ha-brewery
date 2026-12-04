<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "@nanostores/vue";
import { createNavigation } from "@ha-brewery/navigation";
import type { HomeAssistant } from "./brewery-card";
import RecipeCatalog from "./screens/recipe-catalog.vue";
import RecipeDetails from "./screens/recipe-details.vue";
import RecipeImport from "./screens/recipe-import.vue";
import { useRecipeScreenUi } from "./screens/recipe-screen-ui";

const props = defineProps<{ hass?: HomeAssistant }>();

type Screen = { name: "catalog" } | { name: "import" } | { name: "recipe"; id: string };
const navigation = createNavigation<Screen>({ name: "catalog" });
const current = useStore(navigation.state);
const screen = computed(() => current.value.screen);
const ui = useRecipeScreenUi(() => props.hass);
</script>

<template>
  <KeepAlive>
    <RecipeCatalog
      v-if="screen.name === 'catalog'"
      :hass="hass"
      :ui="ui"
      @import="navigation.push({ name: 'import' })"
      @open="(id) => navigation.push({ name: 'recipe', id })"
    />
  </KeepAlive>
  <RecipeImport
    v-if="screen.name === 'import'"
    :hass="hass"
    :ui="ui"
    :can-back="current.canBack"
    @back="navigation.back()"
    @imported="(id) => navigation.replace({ name: 'recipe', id })"
  />
  <RecipeDetails
    v-else-if="screen.name === 'recipe'"
    :key="screen.id"
    :id="screen.id"
    :hass="hass"
    :ui="ui"
    :can-back="current.canBack"
    @back="navigation.back()"
  />
</template>
