<script setup lang="ts">
import { computed, shallowRef } from "vue";
import type { HomeAssistant } from "./brewery-card";
import { useI18n } from "./localization";
import type { RecipeResult } from "./websocket/models.jsonschema";

const props = defineProps<{ hass?: HomeAssistant }>();

type CatalogStatus = "idle" | "loading" | "loaded" | "unavailable";

const status = shallowRef<CatalogStatus>("idle");
const count = shallowRef(0);
const { t } = useI18n(() => props.hass?.language);
const title = computed(() => t("ui.card.title"));

async function refreshRecipes() {
  if (!props.hass || status.value === "loading") return;

  status.value = "loading";
  try {
    const recipes = await props.hass.callWS<RecipeResult[]>({ type: "brewery/recipes/list" });
    count.value = recipes.length;
    status.value = "loaded";
  } catch {
    status.value = "unavailable";
  }
}
</script>

<template>
  <section v-if="title">
    <h2>{{ title }}</h2>
    <button type="button" :disabled="!hass || status === 'loading'" @click="refreshRecipes">
      {{ t("ui.actions.refresh") }}
    </button>
    <div role="status">
      <p v-if="status === 'loading'">{{ t("ui.states.loading") }}</p>
      <p v-else-if="status === 'loaded'">{{ t("ui.card.recipe_count", { count }) }}</p>
      <p v-else-if="status === 'unavailable'">{{ t("ui.states.unavailable") }}</p>
    </div>
  </section>
</template>

<style scoped>
section {
  padding: 16px;
  color: var(--primary-text-color);
  background: var(--ha-card-background, var(--card-background-color));
  border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
  border-radius: var(--ha-card-border-radius, 12px);
}

h2 {
  margin: 0 0 12px;
  font-size: 1.25rem;
}

button {
  min-height: 44px;
  padding-inline: 12px;
  color: inherit;
  background: transparent;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  font: inherit;
  cursor: pointer;
}

button:disabled {
  color: var(--disabled-text-color);
  cursor: default;
}

p {
  margin: 12px 0 0;
}
</style>
