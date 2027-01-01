<script setup lang="ts">
import { createQuantityFormatter } from "../../../shared/formatting/quantity-format";
import { computed, nextTick, useTemplateRef } from "vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import type { Commands } from "../../../websocket/models.jsonschema";
import HopRangeResult from "../hop-range-result.vue";
import RecipeIngredients from "../../recipe/recipe-ingredients.vue";
import RecipeDiagnostics from "../../recipe/recipe-diagnostics.vue";
import RecipeNotes from "../../recipe/recipe-notes.vue";

type Batch = Commands["brewery/batches/get"]["result"];
const props = defineProps<{
  batch: Batch;
  savedRecipe?: Batch["effective_recipe"];
  visible: boolean;
  terminal: boolean;
  batchTimeZone?: string;
  reloadRequired: boolean;
  focusHeading: () => boolean;
}>();
const { hass, i18n, language, numberFormat } = useRecipeScreenUi();
const overview = useTemplateRef<HTMLElement>("overview");

function restoreOverviewFocus() {
  void nextTick(() => {
    if (!props.focusHeading()) overview.value?.focus({ preventScroll: true });
  });
}

const acceptedIbu = computed(() => {
  const ibu = props.batch.effective_hop_ibu;
  if (ibu === undefined) return undefined;
  return createQuantityFormatter(i18n.value, language.value, numberFormat.value).hopForecast(ibu);
});

const rangeMarkers = computed(() => {
  const { batch, effective_hop_ibu: forecast } = props.batch;
  const target = batch.hop_correction
    ? batch.hop_plan?.forecast?.baseline_ibu
    : batch.hop_plan?.target_ibu;
  return { forecast, target };
});

const historicalDates = computed(() => {
  const current = props.batch.batch.brew;
  if (!current || !("started_at" in current)) return [];
  const dates = [{ label: "brew.fields.planned_at" as const, date: current.planned_at }];
  return props.terminal
    ? [...dates, { label: "brew.fields.started_at" as const, date: current.started_at }]
    : dates;
});
</script>

<template>
  <div
    v-show="visible"
    id="batch-panel-overview"
    ref="overview"
    role="tabpanel"
    aria-labelledby="batch-tab-overview"
    tabindex="0"
  >
    <RecipeIngredients
      v-if="savedRecipe && hass"
      part="targets"
      :recipe="savedRecipe.beerjson"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
    />
    <p v-if="acceptedIbu !== undefined">
      {{ i18n.t("hop_plan.saved_forecast") }} · {{ acceptedIbu }}
    </p>
    <HopRangeResult
      v-if="batch.effective_hop_range"
      :range="batch.effective_hop_range"
      :markers="rangeMarkers"
    />
    <RecipeDiagnostics
      v-if="hass"
      :key="batch.batch.id"
      :diagnostics="batch.diagnostics"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
      @focused-panel-removed="restoreOverviewFocus"
    />
    <p v-if="!reloadRequired && batch.diagnostics === undefined" role="status">
      {{ i18n.t("recipe.diagnostics.unavailable") }}
    </p>
    <RecipeNotes
      v-if="savedRecipe"
      :key="batch.batch.id"
      :recipe="savedRecipe.beerjson"
      :original-text="
        (batch.batch.recipe_scale ?? ('recipe' in batch.batch.brew ? undefined : 1)) !== 1
      "
      :i18n="i18n"
    />
    <p v-for="{ label, date } in historicalDates" :key="label" class="historical-date">
      {{ i18n.t(label) }}:
      <time v-if="hass" :datetime="date">{{
        formatDateTime(date, hass, undefined, batchTimeZone)
      }}</time>
    </p>

    <slot />
  </div>
</template>

<style scoped>
.historical-date {
  overflow-wrap: anywhere;
}
</style>
