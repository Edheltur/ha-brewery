<script setup lang="ts">
import { computed } from "vue";
import type { BreweryLocalization } from "../../shared/localization/localization";

const props = defineProps<{
  notes: { key?: string; kind?: string; text?: string; title?: string; source_index?: number }[];
  originalText?: boolean;
  i18n: BreweryLocalization;
}>();

function linkEnd(candidate: string) {
  const openings = { ")": 0, "]": 0 };
  const unmatched = new Set<number>();
  for (let index = 0; index < candidate.length; index++) {
    const char = candidate[index];
    if (char === "(") openings[")"]++;
    if (char === "[") openings["]"]++;
    if (char === ")" || char === "]") {
      if (openings[char]) openings[char]--;
      else unmatched.add(index);
    }
  }

  let end = candidate.length;
  while (end > 0 && (/[.,!?;:]/.test(candidate[end - 1]) || unmatched.has(end - 1))) {
    end--;
  }
  return end;
}

function parts(text: string) {
  return text.split(/(https?:\/\/[^\s<>"']+)/gi).flatMap((part, index) => {
    if (index % 2 === 0) return [{ text: part }];
    const url = part.slice(0, linkEnd(part));
    if (!URL.canParse(url)) return [{ text: part }];
    return [{ text: url, href: url }, { text: part.slice(url.length) }];
  });
}

const renderedNotes = computed(() =>
  props.notes.map((note) => ({ ...note, parts: parts(note.text ?? "") })),
);
</script>

<template>
  <p v-if="originalText" class="notes-context">
    {{ i18n.t("ui.recipe_notes.original") }}
  </p>
  <div v-for="note in renderedNotes" :key="note.source_index ?? note.key ?? note.kind" class="note">
    <strong v-if="note.title">{{ note.title }}</strong>
    <p>
      <template v-for="(part, index) in note.parts" :key="index"
        ><a v-if="'href' in part" :href="part.href" target="_blank" rel="noopener noreferrer">{{
          part.text
        }}</a
        ><template v-else>{{ part.text }}</template></template
      >
    </p>
  </div>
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
