<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import RecipeHeading from "../recipe/recipe-heading.vue";
import FermentationOutlet from "../fermentation/fermentation-outlet.vue";
import { isFermentationAnchor } from "../fermentation/fermentation-data";
import { computed, ref, shallowRef, useTemplateRef, watch } from "vue";
import { bjcpStyleWithOriginal } from "../../shared/localization/localization";
import type { Commands, RecipeResult } from "../../websocket/models.jsonschema";
import { callBreweryWS } from "../../websocket/home-assistant";
import BatchCalendar from "../planning/overview/batch-calendar.vue";
import { batchDate, isTerminalStage } from "../planning/overview/batch-calendar";
import { journalDisplay } from "../brew/brew-display";
import BrewJournal from "../brew/brew-journal.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import ReportChemistry from "./report-chemistry.vue";
import ReportBoil from "./report-boil.vue";
import ReportCooling from "./report-cooling.vue";
import ReportHops from "./report-hops.vue";
import ReportCompleteness from "./report-completeness.vue";
import ReportExtract from "./report-extract.vue";
import ReportMetrology from "./report-metrology.vue";
import ReportSummary from "./report-summary.vue";
import ReportTiming from "./report-timing.vue";
import ReportVolumes from "./report-volumes.vue";
import { useBrewReport, type ReportSnapshot } from "./use-brew-report";

const props = defineProps<{
  batchId: string;
  recipeName?: string;
  canBack: boolean;
  initialSnapshot?: ReportSnapshot;
  canOpenBatch: boolean;
  exporting?: boolean;
  showExport?: boolean;
}>();
const emit = defineEmits<{ back: []; openJournal: []; openBatch: [] }>();
const { opening, hass, i18n, formatting, onlineContext } = useRecipeScreenUi();
const {
  snapshot,
  live,
  loading,
  failure,
  mismatch,
  refresh,
  action,
  stale,
  calculate,
  calculation,
  reconciling,
  calculationNotice,
} = useBrewReport(hass, props.batchId, onlineContext, props.initialSnapshot);
const readError = computed(
  () =>
    failure.value ??
    (!loading.value && (mismatch.value || (!live.value && (!snapshot.value || reconciling.value)))
      ? {
          message: i18n.value.t(
            mismatch.value ? "brew.report.revision_mismatch" : "brew.messages.disconnected",
          ),
          path: undefined,
        }
      : undefined),
);
const reportHeading = useTemplateRef<HTMLElement>("reportHeading");
const reportStatus = useTemplateRef<HTMLElement>("reportStatus");
const retryError = shallowRef<typeof readError.value>();
const showRetry = useDelayedPending(() => Boolean(retryError.value && loading.value));
const displayedReadError = computed(() => retryError.value ?? readError.value);
watch(loading, (busy) => {
  if (!busy) retryError.value = undefined;
});
function retryReport() {
  if (loading.value || retryError.value || !readError.value) return;
  reportStatus.value?.focus({ preventScroll: true });
  retryError.value = readError.value;
  refresh();
  if (!loading.value) retryError.value = undefined;
}
const display = computed(() =>
  snapshot.value
    ? journalDisplay(
        i18n.value,
        formatting.value,
        snapshot.value.state.time_zone,
        snapshot.value.report.soda_mixture !== undefined,
      )
    : undefined,
);
const calendar = computed(() => {
  if (!snapshot.value || !display.value) return undefined;
  const { state, report } = snapshot.value;
  const stage = display.value.stage(report.stage);
  return {
    date: batchDate({
      status: report.stage,
      started_at: state.started_at,
      ended_at: state.stage_started_at,
    }),
    status: isTerminalStage(report.stage)
      ? stage
      : `${stage} · ${i18n.value.t("brew.report.partial")}`,
  };
});
const anchors = computed(
  () =>
    snapshot.value?.state.journal.flatMap(({ entries }) =>
      entries.flatMap(({ entry }) => (isFermentationAnchor(entry) ? [entry] : [])),
    ) ?? [],
);
const recipe = shallowRef<{
  name: string;
  glass?: RecipeResult["glass"];
  carbonated?: boolean;
  color?: { unit: string; value: number };
  style?: string;
  bjcp?: RecipeResult["bjcp_style"];
}>();
const styleName = computed(() => {
  const bjcp = recipe.value?.bjcp;
  return bjcp
    ? bjcpStyleWithOriginal(
        i18n.value,
        bjcp,
        bjcp.family === "mead" ? recipe.value?.style : undefined,
      )
    : recipe.value?.style;
});
const batchReading = shallowRef<Commands["brewery/batches/get"]["result"]>();
const recipeFailure = ref(false);
const recipeRetry = ref(0);
watch(
  [live, recipeRetry],
  async ([connected], _, onCleanup) => {
    const client = hass.value;
    recipeFailure.value = false;
    if (!client || !connected) return;
    let disposed = false;
    onCleanup(() => {
      disposed = true;
    });
    try {
      const result = await callBreweryWS(client, {
        type: "brewery/batches/get",
        batch_id: props.batchId,
      });
      if (disposed) return;
      const { id, brew } = result.batch;
      if (id !== props.batchId || !("recipe" in brew)) {
        recipeFailure.value = true;
        return;
      }
      batchReading.value = result;
      const { name, style } = brew.recipe.beerjson;
      recipe.value = {
        name,
        glass: result.glass,
        carbonated: result.carbonated,
        color: brew.recipe.beerjson.color_estimate,
        style: style?.name,
        bjcp: result.bjcp_style,
      };
    } catch {
      if (!disposed) recipeFailure.value = true;
    }
  },
  { immediate: true, flush: "sync" },
);
const duration = computed(() => {
  if (!snapshot.value || !display.value) return "—";
  const { report } = snapshot.value;
  if (["completed", "cancelled"].includes(report.stage)) {
    return display.value.duration(report.elapsed_seconds);
  }
  const finished = report.stages.filter(({ finished }) => finished);
  return finished.length
    ? display.value.duration(finished.reduce((total, stage) => total + stage.elapsed_seconds, 0))
    : "—";
});
</script>

<template>
  <RecipeScreen
    :title="i18n.t('brew.report.title')"
    :can-back="canBack"
    :initial-pending="loading && !snapshot && !retryError"
    :scroll-ready="Boolean(snapshot)"
    :pending="loading"
    :failure="snapshot ? undefined : displayedReadError"
    :retain-content="Boolean(snapshot)"
    :requires="['expansion', 'dropdown']"
    @back="emit('back')"
  >
    <template #heading>
      <h2 class="report-title">
        {{ i18n.t("brew.report.title")
        }}<span
          class="report-export"
          role="status"
          :aria-busy="Boolean(exporting)"
          :aria-label="exporting ? i18n.t('brew.report.export_pending') : undefined"
          ><ha-spinner v-if="showExport" aria-hidden="true"
        /></span>
      </h2>
    </template>
    <article v-if="snapshot && display" class="report">
      <header>
        <RecipeHeading
          :glass="recipe?.glass"
          :carbonated="recipe?.carbonated"
          :color="recipe?.color"
          ><h3 ref="reportHeading" tabindex="-1">
            {{ recipe?.name ?? recipeName ?? batchId }}
          </h3></RecipeHeading
        >
        <div v-if="styleName">
          {{ styleName }}<template v-if="recipe?.bjcp"> · BJCP {{ recipe.bjcp.code }}</template>
        </div>
        <BatchCalendar
          v-if="calendar"
          :date="calendar.date"
          :status="calendar.status"
          :unavailable="i18n.t('ui.states.no_data')"
          :hass="hass"
          :time-zone="snapshot.state.time_zone"
        />
        <div ref="reportStatus" class="report-status" role="status" tabindex="-1">
          <span aria-hidden="true">{{ i18n.t("brew.report.snapshot_stale") }}</span>
          <span v-if="readError">{{ i18n.t("brew.report.snapshot_stale") }}</span>
        </div>
        <ha-alert v-if="recipeFailure && !recipe" alert-type="error" role="status">
          {{ i18n.t("brew.report.recipe_unavailable") }}
          <ha-button appearance="plain" @click="recipeRetry++">{{
            i18n.t("ui.actions.retry")
          }}</ha-button>
        </ha-alert>
      </header>
      <section v-if="snapshot.report.soda_mixture !== undefined">
        <h3>{{ i18n.translateDynamic("carbonation.mixture_measured") }}</h3>
        <p v-if="snapshot.report.soda_mixture">
          {{ snapshot.report.soda_mixture.volume.value }}
          {{ snapshot.report.soda_mixture.volume.unit }}
        </p>
        <p v-else>{{ i18n.t("ui.planning.unknown") }}</p>
        <ha-alert alert-type="warning">{{
          i18n.translateDynamic("carbonation.juice_storage")
        }}</ha-alert>
      </section>
      <section v-else-if="snapshot.report.soda_water !== undefined">
        <h3>{{ i18n.translateDynamic("process.stages.water_mineralization.title") }}</h3>
        <p v-if="snapshot.report.soda_water">
          {{ snapshot.report.soda_water.volume.value }}
          {{ snapshot.report.soda_water.volume.unit }} ·
          {{ snapshot.report.soda_water.temperature.value }}
          {{ snapshot.report.soda_water.temperature.unit }}
        </p>
        <p v-else>{{ i18n.t("ui.planning.unknown") }}</p>
      </section>
      <template v-else>
        <ReportSummary :report="snapshot.report" :duration="duration" />
        <section v-if="anchors.length">
          <h4>{{ i18n.t("brew.fermentation.title") }}</h4>
          <FermentationOutlet :batch-id="batchId" :anchors="anchors" report visible />
        </section>
        <ReportCompleteness
          :report="snapshot.report"
          @focused-panel-removed="reportHeading?.focus({ preventScroll: true })"
        />
        <ReportTiming :report="snapshot.report" :state="snapshot.state" />
        <ReportVolumes :report="snapshot.report" />
        <ReportExtract :report="snapshot.report" />
        <ReportChemistry :report="snapshot.report" :state="snapshot.state" />
        <ReportBoil
          v-if="
            snapshot.report.volumes.thermal_stage != null ||
            snapshot.report.volumes.final_output_l === undefined
          "
          :report="snapshot.report"
          :state="snapshot.state"
        />
        <ReportCooling
          v-if="
            snapshot.report.volumes.thermal_stage != null ||
            snapshot.report.volumes.final_output_l === undefined
          "
          :report="snapshot.report"
          :state="snapshot.state"
        />
        <ReportHops
          v-if="snapshot.report.factual_ibu || snapshot.report.planned_hops?.length"
          :snapshot="snapshot"
          :batch-reading="batchReading"
          :action="action"
          :stale="stale"
          :calculation="calculation"
          :notice="calculationNotice"
          @calculate="calculate"
        />
        <ReportMetrology :report="snapshot.report" :state="snapshot.state" />
      </template>
      <section class="report-chronology">
        <h3>{{ i18n.t("brew.report.chronology") }}</h3>
        <BrewJournal :state="snapshot.state" read-only />
      </section>
      <footer>
        <ha-button
          appearance="plain"
          :loading.prop="opening?.name === 'journal'"
          @click="emit('openJournal')"
          >{{ i18n.t("brew.journal.title") }}</ha-button
        >
        <ha-button
          v-if="canOpenBatch"
          appearance="plain"
          :loading.prop="opening?.name === 'planning'"
          @click="emit('openBatch')"
          >{{ i18n.t("brew.report.batch_details") }}</ha-button
        >
      </footer>
    </article>
    <template #after-status>
      <ha-alert v-if="snapshot && displayedReadError" alert-type="error" role="alert">
        {{ displayedReadError.message ?? i18n.t("ui.catalog.request_failed") }}
        <code v-if="!displayedReadError.message && displayedReadError.path !== undefined">{{
          displayedReadError.path
        }}</code>
      </ha-alert>
      <ha-button
        v-if="displayedReadError"
        :disabled.prop="loading || Boolean(retryError)"
        :loading.prop="showRetry"
        :aria-busy="loading"
        @click="retryReport"
        >{{ i18n.t("ui.actions.retry") }}</ha-button
      >
    </template>
  </RecipeScreen>
</template>

<style scoped>
.report-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ha-space-2, 8px);
}
.report-export {
  flex: 0 0 24px;
  height: 24px;
}
.report-export ha-spinner {
  display: block;
  --ha-spinner-size: 24px;
}
.report-status {
  display: grid;
  font-size: var(--ha-font-size-s, 12px);
}
.report-status > span {
  grid-area: 1 / 1;
}
.report-status > [aria-hidden] {
  visibility: hidden;
}
.report > :deep(.summary) {
  margin-block-start: var(--ha-space-1, 4px);
}
.report header {
  color: var(--secondary-text-color);
}
.report header .recipe-heading {
  margin-block-end: var(--ha-space-3, 12px);
}
.report header h3 {
  color: var(--primary-text-color);
}
.report > :deep(section) {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: var(--ha-space-4, 16px);
}
.report :deep(dl:not(.summary-grid, .pair-values, .fermentation-metrics, .sample dl)) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, max-content);
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
  margin-block: var(--ha-space-2, 8px);
}
.report :deep(dd:not(.sample dd, .pair-values dd)) {
  margin: 0;
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.report :deep(.hint) {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
.report :deep(summary) {
  display: list-item;
  min-block-size: 44px;
  align-content: center;
  cursor: pointer;
}
.report :deep(.table-region) {
  overflow-x: auto;
  max-inline-size: 100%;
}
footer {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px);
  margin-block-start: var(--ha-space-3, 12px);
}
</style>
