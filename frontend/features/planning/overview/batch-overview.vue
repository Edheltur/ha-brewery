<script setup lang="ts">
import { computed, nextTick, useTemplateRef } from "vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import { decimalFormatter } from "../../../shared/forms/form-values";
import type { Commands } from "../../../websocket/models.jsonschema";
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
const { hass, i18n } = useRecipeScreenUi();
const overview = useTemplateRef<HTMLElement>("overview");

function restoreOverviewFocus() {
  void nextTick(() => {
    if (!props.focusHeading()) overview.value?.focus({ preventScroll: true });
  });
}

const acceptedIbu = computed(() => {
  const ibu = props.batch.effective_hop_ibu;
  if (ibu === undefined) return undefined;
  const format = decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format);
  return format(Math.round(ibu * 10) / 10);
});

const acceptedRange = computed(() => {
  const range = props.batch.effective_hop_range;
  if (!range) return undefined;
  const format = decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format);
  const lower = format(Math.round(range.lower_ibu * 10) / 10);
  const upper = format(Math.round(range.upper_ibu * 10) / 10);
  const [covered, total] = range.coverage.split("/");
  return {
    value: `${lower === upper ? lower : `${lower}–${upper}`} IBU`,
    coverage: range.coverage,
    partial: covered !== total,
  };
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
      {{ i18n.t("hop_plan.saved_forecast") }} · {{ acceptedIbu }} IBU
    </p>
    <p v-if="acceptedRange">
      {{
        i18n.t("hop_plan.range_result", {
          value: acceptedRange.value,
          coverage: acceptedRange.coverage,
        })
      }}
      <template v-if="acceptedRange.partial"> · {{ i18n.t("hop_plan.range_partial") }} </template>
    </p>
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
