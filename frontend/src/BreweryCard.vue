<script setup lang="ts">
import { computed, shallowRef, watch } from "vue";
import type { HomeAssistant } from "./card";
import { loadMessages } from "./localization";

const props = defineProps<{ hass?: HomeAssistant }>();

type RecipeResult = { recipe: { beerjson: { name: string } } };
type CatalogStatus = "idle" | "loading" | "loaded" | "unavailable";

const status = shallowRef<CatalogStatus>("idle");
const count = shallowRef(0);
const translate = shallowRef<Awaited<ReturnType<typeof loadMessages>>>();
const language = computed(() => props.hass?.language);

watch(
  language,
  async (value, _, onCleanup) => {
    if (!value) return;

    let current = true;
    onCleanup(() => {
      current = false;
    });
    try {
      const messages = await loadMessages(value);
      if (current) translate.value = messages;
    } catch (error) {
      console.warn("Could not load brewery translations", error);
      if (current && !translate.value) translate.value = (key) => key;
    }
  },
  { immediate: true },
);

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
  <section v-if="translate">
    <h2>{{ translate("title") }}</h2>
    <button type="button" :disabled="!hass || status === 'loading'" @click="refreshRecipes">
      {{ translate("refresh") }}
    </button>
    <div role="status">
      <p v-if="status === 'loading'">{{ translate("loading") }}</p>
      <p v-else-if="status === 'loaded'">{{ translate("recipe_count", { count }) }}</p>
      <p v-else-if="status === 'unavailable'">{{ translate("unavailable") }}</p>
    </div>
  </section>
</template>
