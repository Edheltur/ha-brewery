<script setup lang="ts">
import { computed, onScopeDispose, useTemplateRef } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewNoteBody from "./brew-note-body.vue";
import { useBrewNoteReading } from "./brew-note-reading";

type Projection = NonNullable<BrewState["recipe_notes"]>;
const props = defineProps<{
  notes: Projection["groups"][number]["notes"][number][];
  scale: Projection["scale"];
  profile: "mash" | "boil";
}>();
const { i18n } = useRecipeScreenUi();
const reading = useBrewNoteReading();
const panel = useTemplateRef<HTMLElementTagNameMap["ha-expansion-panel"]>("panel");
const notes = computed(() =>
  props.notes.map((note) => ({
    ...note,
    title:
      props.notes.length > 1 && note.kind !== "step"
        ? i18n.value.t(`ui.recipe_notes.field_${note.kind}`)
        : undefined,
  })),
);

function header() {
  return (
    panel.value?.shadowRoot?.querySelector<HTMLElement>('[part="summary"]') ??
    panel.value ??
    undefined
  );
}
reading?.triggers.set("local", header);
onScopeDispose(() => reading?.triggers.delete("local"));

function change(event: CustomEvent<{ expanded: boolean }>) {
  const trigger = header();
  if (reading && trigger && event.detail.expanded !== (reading.opened.value === "local")) {
    reading.toggle("local", trigger);
  }
}
</script>

<template>
  <ha-expansion-panel
    v-if="reading"
    ref="panel"
    :header="i18n.t(`ui.recipe_notes.local_${profile}`)"
    :expanded.prop="reading.opened.value === 'local'"
    @expanded-will-change.self="change"
  >
    <BrewNoteBody
      v-if="reading.opened.value === 'local'"
      :notes="notes"
      :scale="scale"
      @finish="reading.finish()"
    />
  </ha-expansion-panel>
</template>
