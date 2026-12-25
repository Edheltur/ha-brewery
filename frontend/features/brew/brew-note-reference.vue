<script setup lang="ts">
import { computed, reactive, ref, useTemplateRef, watchEffect } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewNoteBody from "./brew-note-body.vue";
import { readingHeight, useBrewNoteReading } from "./brew-note-reading";

const props = defineProps<{ projection: NonNullable<BrewState["recipe_notes"]> }>();
const { i18n } = useRecipeScreenUi();
const reading = useBrewNoteReading();
const reference = useTemplateRef<HTMLElement>("reference");
const expanded = reading?.referenceGroups.value ?? reactive(new Set<string>());
const longGroups = reactive(new Set<string>());
const longReference = ref(false);
const lastExpanded = computed(() =>
  props.projection.groups.findLast(({ key }) => expanded.has(key)),
);
watchEffect(
  (cleanup) => {
    const element = reference.value;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      longReference.value = element.getBoundingClientRect().height > readingHeight(element);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    measure();
    cleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    });
  },
  { flush: "post" },
);
</script>

<template>
  <div ref="reference">
    <BrewNoteBody
      v-if="projection.groups.length === 1"
      :notes="projection.groups[0].notes"
      :scale="projection.scale"
      @finish="reading?.finish()"
    />
    <template v-else>
      <ha-expansion-panel
        v-for="group in projection.groups"
        :key="group.key"
        :header="i18n.t(`ui.recipe_notes.${group.key}`)"
        :expanded.prop="expanded.has(group.key)"
        @expanded-will-change.self="
          $event.detail.expanded ? expanded.add(group.key) : expanded.delete(group.key)
        "
      >
        <BrewNoteBody
          v-if="expanded.has(group.key)"
          :notes="group.notes"
          :scale="projection.scale"
          @length="$event ? longGroups.add(group.key) : longGroups.delete(group.key)"
          @finish="reading?.finish()"
        />
      </ha-expansion-panel>
    </template>
  </div>
  <ha-button
    v-if="longReference && lastExpanded && !longGroups.has(lastExpanded.key)"
    appearance="plain"
    type="button"
    @click="reading?.finish()"
  >
    {{ i18n.t("ui.recipe_notes.finish") }}
  </ha-button>
</template>
