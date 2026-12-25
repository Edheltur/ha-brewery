<script setup lang="ts">
import { computed, reactive } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewNoteBody from "./brew-note-body.vue";
import { useBrewNoteReading } from "./brew-note-reading";

const props = defineProps<{ projection: NonNullable<BrewState["recipe_notes"]> }>();
const { i18n } = useRecipeScreenUi();
const reading = useBrewNoteReading();
const expanded = reading?.referenceGroups.value ?? reactive(new Set<string>());
const sizes = reactive(new Map<string, { height: number; available: number }>());
const needsFooter = computed(() => {
  const measured = props.projection.groups.flatMap(({ key }) => {
    const size = sizes.get(key);
    return expanded.has(key) && size ? [size] : [];
  });
  const last = measured.at(-1);
  if (!last || last.height > last.available) return false;

  const shortHeight = measured.reduce(
    (total, size) => total + (size.height <= size.available ? size.height : 0),
    0,
  );
  return shortHeight > last.available;
});
</script>

<template>
  <div>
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
          @measure="$event ? sizes.set(group.key, $event) : sizes.delete(group.key)"
          @finish="reading?.finish()"
        />
      </ha-expansion-panel>
    </template>
  </div>
  <ha-button v-if="needsFooter" appearance="plain" type="button" @click="reading?.finish()">
    {{ i18n.t("ui.recipe_notes.finish") }}
  </ha-button>
</template>
