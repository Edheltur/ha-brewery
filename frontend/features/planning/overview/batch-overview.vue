<script setup lang="ts">
import { nextTick, useTemplateRef } from "vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
import BatchMetrics from "./batch-metrics.vue";
import type { FermentationAnchor } from "../../fermentation/fermentation-portions";
import type { FermentationData } from "../../fermentation/fermentation-data";
import RecipeDiagnostics from "../../recipe/recipe-diagnostics.vue";
import RecipeNotes from "../../recipe/recipe-notes.vue";

type Batch = Commands["brewery/batches/get"]["result"];
const props = defineProps<{
  batch: Batch;
  savedRecipe?: Batch["effective_recipe"];
  portions: readonly FermentationAnchor[];
  fermentationData: FermentationData;
  soda: boolean;
  visible: boolean;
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
    <BatchMetrics
      v-if="savedRecipe && !soda"
      :key="batch.batch.id"
      :recipe="savedRecipe.beerjson"
      :portions="portions"
      :fermentation-data="fermentationData"
      :forecast="batch.effective_hop_ibu"
      :stale="reloadRequired"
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
    <slot />
  </div>
</template>
