<script setup lang="ts">
import { computed, ref } from "vue";
import WaterProfilePreview from "./water-profile-preview.vue";
import { translateBjcpStyle } from "../localization";
import { createQuantityFormatter } from "../quantity-format";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Options = NonNullable<RecipeResult["water"]>;
const props = defineProps<{ water: Options; disabled: boolean }>();
const emit = defineEmits<{ apply: [values: Options["targets"]] }>();
const { hass, i18n } = useRecipeScreenUi();

const photos = import.meta.glob<string>("../assets/cities/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});
const failedPhotos = ref(new Set<string>());
const matrix = [
  ["pale_malty", "balanced_pale", "pale_hoppy"],
  ["amber_malty", "balanced_amber", "amber_hoppy"],
  ["dark_malty", "balanced_dark", "dark_hoppy"],
] as const;
const selected = ref("");
const format = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);
const catalog = computed(() =>
  props.water.catalog.map((entry) => ({
    ...entry,
    key: `catalog:${entry.name}`,
    title: i18n.value.translateOptional(`water_profiles.${entry.name}.title`) ?? entry.name,
  })),
);
const functional = computed(() => catalog.value.filter((entry) => entry.kind === "functional"));
const historical = computed(() => catalog.value.filter((entry) => entry.kind === "historical"));
const rows = computed(() =>
  matrix.map((row) => row.map((name) => functional.value.find((entry) => entry.name === name))),
);
const other = computed(() =>
  functional.value.filter((entry) => !rows.value.some((row) => row.includes(entry))),
);
const author = computed(() =>
  props.water.author.map((entry, index) => ({
    ...entry,
    key: `author:${index}:${entry.name}`,
    title: entry.name,
  })),
);
const rowLabels = ["pale", "amber", "dark"] as const;
const columnLabels = ["malty", "balanced", "hoppy"] as const;

function quantity(value: number | undefined) {
  if (value === undefined) return "—";
  return format.value.quantity({ value, unit: "mg/l" }, "waterProfile");
}

function photo(name: string) {
  return failedPhotos.value.has(name) ? undefined : photos[`../assets/cities/${name}.webp`];
}
</script>

<template>
  <div class="picker">
    <strong>{{ i18n.t("water.profiles.functional") }}</strong>
    <div class="matrix">
      <template v-for="(row, index) in rows" :key="index">
        <strong class="matrix-heading">{{ i18n.t(`water.profiles.${rowLabels[index]}`) }}</strong>
        <template v-for="(entry, column) in row" :key="column">
          <button
            v-if="entry"
            type="button"
            class="cell"
            :class="`row-${index}`"
            :disabled="disabled"
            :aria-pressed="selected === entry.key"
            @click="selected = entry.key"
          >
            <strong aria-hidden="true">{{
              i18n.t(`water.profiles.${columnLabels[column]}`)
            }}</strong>
            <span class="visually-hidden">{{ entry.title }}</span>
            <span>{{ quantity(entry.diagnostics.total) }}</span>
            <small v-if="entry.matches_style">{{
              i18n.t("water.messages.profile_matches_style")
            }}</small>
          </button>
          <div v-else></div>
        </template>
      </template>
    </div>
    <div v-if="other.length" class="special">
      <button
        v-for="entry in other"
        :key="entry.key"
        type="button"
        :disabled="disabled"
        :aria-pressed="selected === entry.key"
        @click="selected = entry.key"
      >
        <strong>{{ entry.title }}</strong>
        <small v-if="entry.matches_style">{{
          i18n.t("water.messages.profile_matches_style")
        }}</small>
      </button>
    </div>
    <WaterProfilePreview
      v-for="entry in functional.filter(({ key }) => key === selected)"
      :key="entry.key"
      :profile="entry"
      :disabled="disabled"
      @apply="emit('apply', entry.values)"
    />
    <template v-if="historical.length">
      <strong>{{ i18n.t("water.profiles.historical") }}</strong>
      <template v-for="entry in historical" :key="entry.key">
        <button
          type="button"
          class="city"
          :disabled="disabled"
          :aria-pressed="selected === entry.key"
          @click="selected = entry.key"
        >
          <span class="thumbnail" aria-hidden="true">
            <img
              v-if="photo(entry.name)"
              :src="photo(entry.name)"
              alt=""
              loading="lazy"
              @error="failedPhotos.add(entry.name)"
            />
          </span>
          <span>
            <strong>{{ entry.title }}</strong>
            <small v-if="entry.styles.length">{{
              entry.styles.map((style) => translateBjcpStyle(i18n, style)).join(", ")
            }}</small>
            <small v-if="entry.matches_style">{{
              i18n.t("water.messages.profile_matches_style")
            }}</small>
          </span>
        </button>
        <WaterProfilePreview
          v-if="entry.key === selected"
          :profile="entry"
          :disabled="disabled"
          @apply="emit('apply', entry.values)"
        />
      </template>
    </template>
    <template v-if="author.length">
      <strong>{{ i18n.t("water.profiles.author") }}</strong>
      <template v-for="entry in author" :key="entry.key">
        <button
          type="button"
          :disabled="disabled"
          :aria-pressed="selected === entry.key"
          @click="selected = entry.key"
        >
          {{ entry.title }}
        </button>
        <WaterProfilePreview
          v-if="entry.key === selected"
          :profile="entry"
          :disabled="disabled"
          @apply="emit('apply', entry.values)"
        />
      </template>
    </template>
  </div>
</template>

<style scoped>
.picker,
.matrix,
.special {
  display: grid;
  gap: 8px;
}
.picker {
  margin-block: 12px;
}
.matrix {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
}
.special {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
button {
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 2px solid var(--divider-color);
  border-radius: 8px;
  min-height: 44px;
  min-width: 0;
  padding: 6px;
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
}
button:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 1px;
}
button[aria-pressed="true"] {
  border-color: var(--primary-color);
  text-decoration: underline;
}
button:disabled {
  color: var(--disabled-text-color);
}
.cell.row-0 {
  background: color-mix(in srgb, #f8d674 18%, var(--secondary-background-color));
}
.cell.row-1 {
  background: color-mix(in srgb, #da8c39 24%, var(--secondary-background-color));
}
.cell.row-2 {
  background: color-mix(in srgb, #a54b37 28%, var(--secondary-background-color));
}
.cell span,
small {
  display: block;
}
small {
  color: var(--secondary-text-color);
}
.city {
  display: grid;
  grid-template-columns: 80px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}
.thumbnail {
  aspect-ratio: 4 / 3;
  overflow: hidden;
  border-radius: 4px;
  background: var(--divider-color);
}
.thumbnail img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.matrix-heading {
  grid-column: 1 / -1;
  margin-block-start: 4px;
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
