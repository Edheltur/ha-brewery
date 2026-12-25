<script setup lang="ts">
import { computed } from "vue";
import RecipeNoteText from "./recipe-note-text.vue";
import RecipeNotePanel from "./recipe-note-panel.vue";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import type { BreweryLocalization } from "../../shared/localization/localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  originalText?: boolean;
  i18n: BreweryLocalization;
}>();

type Note = { key: string; text?: string; title?: string };
type Step = { name: string; description?: string };

function notes(description?: string, text?: string, steps?: Step[]): Note[] {
  return [
    { key: "description", text: description },
    { key: "notes", text },
    ...(steps ?? []).map(({ name, description }, index) => ({
      key: String(index),
      title: name,
      text: description,
    })),
  ].filter(({ text }) => text?.trim());
}

const groups = computed(() => {
  const { mash, boil, fermentation, packaging } = props.recipe;
  return [
    { key: "general" as const, notes: notes(undefined, props.recipe.notes) },
    { key: "mash" as const, notes: notes(undefined, mash?.notes, mash?.mash_steps) },
    { key: "boil" as const, notes: notes(boil?.description, boil?.notes, boil?.boil_steps) },
    {
      key: "fermentation" as const,
      notes: notes(
        fermentation?.description,
        fermentation?.notes,
        fermentation?.fermentation_steps,
      ),
    },
    { key: "packaging" as const, notes: notes(packaging?.description, packaging?.notes) },
  ].filter((group) => group.notes.length);
});
</script>

<template>
  <RecipeNotePanel v-if="groups.length" :header="i18n.t('ui.recipe_notes.title') ?? ''">
    <RecipeNotePanel
      v-for="group in groups"
      :key="group.key"
      :header="i18n.t(`ui.recipe_notes.${group.key}`) ?? ''"
      :collapse-label="i18n.t('ui.recipe_notes.close_group')"
    >
      <RecipeNoteText :notes="group.notes" :original-text="originalText" :i18n="i18n" />
    </RecipeNotePanel>
  </RecipeNotePanel>
</template>
