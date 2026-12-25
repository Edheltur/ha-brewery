<script setup lang="ts">
import { computed, reactive } from "vue";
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
const expanded = reactive<Record<string, boolean>>({});

function parts(text: string) {
  return text.split(/(https?:\/\/[^\s<>"']+)/gi).flatMap((part, index) => {
    if (index % 2 === 0) return [{ text: part }];
    const url = part.replace(/[.,!?;:)\]]+$/, "");
    if (!URL.canParse(url)) return [{ text: part }];
    return [{ text: url, href: url }, { text: part.slice(url.length) }];
  });
}

const renderedGroups = computed(() =>
  groups.value.map((group) => ({
    ...group,
    notes: group.notes.map((note) => ({ ...note, parts: parts(note.text ?? "") })),
  })),
);
</script>

<template>
  <RecipeNotePanel
    v-if="renderedGroups.length"
    :header="i18n.t('ui.recipe_notes.title') ?? ''"
    v-model:expanded="expanded.root"
    :collapse-label="renderedGroups.length === 1 ? i18n.t('ui.recipe_notes.close_all') : undefined"
  >
    <template v-for="group in renderedGroups" :key="group.key">
      <component
        :is="renderedGroups.length === 1 ? 'div' : RecipeNotePanel"
        v-bind="
          renderedGroups.length === 1
            ? {}
            : {
                header: i18n.t(`ui.recipe_notes.${group.key}`),
                expanded: expanded[group.key],
                collapseLabel: i18n.t('ui.recipe_notes.close_group'),
                'onUpdate:expanded': (open: boolean) => {
                  expanded[group.key] = open;
                },
              }
        "
      >
        <p v-if="originalText" class="notes-context">
          {{ i18n.t("ui.recipe_notes.original") }}
        </p>
        <div v-for="note in group.notes" :key="note.key" class="note">
          <strong v-if="note.title">{{ note.title }}</strong>
          <p>
            <template v-for="(part, index) in note.parts" :key="index"
              ><a
                v-if="'href' in part"
                :href="part.href"
                target="_blank"
                rel="noopener noreferrer"
                >{{ part.text }}</a
              ><template v-else>{{ part.text }}</template></template
            >
          </p>
        </div>
      </component>
    </template>
  </RecipeNotePanel>
</template>

<style scoped>
.notes-context {
  color: var(--secondary-text-color);
  margin-block: 0 var(--ha-space-2, 8px);
}
.note {
  overflow-wrap: anywhere;
}
.note p {
  white-space: pre-wrap;
  margin-block: 0 var(--ha-space-3, 12px);
}
.note a {
  color: var(--primary-color);
}
</style>
