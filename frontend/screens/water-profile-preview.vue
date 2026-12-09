<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "../quantity-format";
import { ions, ionScales } from "../water-ions";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

type Option = NonNullable<RecipeResult["water"]>["author"][number];
defineProps<{ profile: Option & { title: string }; disabled: boolean }>();
const emit = defineEmits<{ apply: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const format = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);

function quantity(value: number | undefined, unit = "1") {
  return value === undefined ? "—" : format.value.quantity({ value, unit }, "waterProfile");
}
</script>

<template>
  <div class="summary">
    <div class="preview" aria-live="polite">
      <strong>{{ profile.title }}</strong>
      <div v-for="ion in ions" :key="ion">
        <div class="reading">
          <span>{{ ionScales[ion].symbol }}</span>
          <span>{{ quantity(profile.values[ion], "mg/l") }}</span>
        </div>
        <div class="track" aria-hidden="true">
          <div
            class="bar"
            :class="{ beyond: (profile.values[ion] ?? 0) > ionScales[ion].maximum }"
            :style="{
              inlineSize: `${Math.min(100, (100 * (profile.values[ion] ?? 0)) / ionScales[ion].maximum)}%`,
            }"
          ></div>
        </div>
      </div>
      <dl>
        <dt>{{ i18n.t("water.profiles.total") }}</dt>
        <dd>
          {{ quantity(profile.diagnostics.total, "mg/l") }}
        </dd>
        <dt>SO₄ / Cl</dt>
        <dd>{{ quantity(profile.diagnostics.ratio) }}</dd>
        <dt>{{ i18n.t("water.profiles.alkalinity") }}</dt>
        <dd>
          {{ quantity(profile.diagnostics.alkalinity, "mg/l CaCO₃") }}
        </dd>
        <dt>Cl + SO₄</dt>
        <dd>
          {{ quantity(profile.diagnostics.chloride_sulfate, "mg/l") }}
        </dd>
      </dl>
    </div>
    <ha-button :disabled="!profile || disabled" @click="!disabled && emit('apply')">
      {{ i18n.t("water.actions.apply_profile") }}
    </ha-button>
  </div>
</template>

<style scoped>
.summary,
.preview {
  display: grid;
  gap: 8px;
}
.preview {
  border-block: 1px solid var(--divider-color);
  padding-block: 10px;
}
.reading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 12px;
}
.track {
  background: var(--divider-color);
  border-radius: 4px;
  overflow: hidden;
}
.bar {
  height: 6px;
  background: var(--primary-color);
}
.bar.beyond {
  background: repeating-linear-gradient(
    135deg,
    var(--primary-color) 0 5px,
    var(--divider-color) 5px 8px
  );
}
dl {
  margin: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, auto);
  gap: 4px 8px;
}
dd {
  margin: 0;
  text-align: end;
  overflow-wrap: anywhere;
}
</style>
