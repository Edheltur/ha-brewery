<script setup lang="ts">
import { ref, useTemplateRef, watchEffect } from "vue";
import RecipeNoteText from "../recipe/recipe-note-text.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewState } from "../../websocket/models.jsonschema";
import { readingHeight } from "./brew-note-reading";

type Projection = NonNullable<BrewState["recipe_notes"]>;
defineProps<{
  notes: Projection["groups"][number]["notes"][number][];
  scale: Projection["scale"];
}>();
const emit = defineEmits<{ finish: []; length: [long: boolean] }>();
const { i18n } = useRecipeScreenUi();
const body = useTemplateRef<HTMLElement>("body");
const long = ref(false);
watchEffect(
  (cleanup) => {
    const element = body.value;
    if (!element) return;
    const measure = () => {
      if (!element.getClientRects().length) return;
      long.value = element.getBoundingClientRect().height > readingHeight(element);
      emit("length", long.value);
    };
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    measure();
    cleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      emit("length", false);
    });
  },
  { flush: "post" },
);
</script>

<template>
  <div ref="body">
    <RecipeNoteText :notes="notes" :original-text="scale !== 'original'" :i18n="i18n" />
  </div>
  <ha-button v-if="long" appearance="plain" type="button" @click="emit('finish')">
    {{ i18n.t("ui.recipe_notes.finish") }}
  </ha-button>
</template>
