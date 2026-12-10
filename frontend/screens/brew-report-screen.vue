<script setup lang="ts">
import { computed } from "vue";
import { brewDisplay } from "./brew-display";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import ReportChemistry from "./report/report-chemistry.vue";
import ReportBoil from "./report/report-boil.vue";
import ReportCooling from "./report/report-cooling.vue";
import ReportCompleteness from "./report/report-completeness.vue";
import ReportExtract from "./report/report-extract.vue";
import ReportMetrology from "./report/report-metrology.vue";
import ReportSummary from "./report/report-summary.vue";
import ReportTiming from "./report/report-timing.vue";
import ReportVolumes from "./report/report-volumes.vue";
import { useBrewReport } from "./use-brew-report";

const props = defineProps<{
  batchId: string;
  recipeName?: string;
  canBack: boolean;
  canOpenBatch: boolean;
}>();
const emit = defineEmits<{ back: []; openJournal: []; openBatch: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const { snapshot, loading, failure, mismatch, refresh } = useBrewReport(hass, props.batchId);
const readError = computed(
  () =>
    failure.value ??
    (!loading.value && !snapshot.value
      ? {
          message: i18n.value.t(
            mismatch.value ? "brew.report.revision_mismatch" : "brew.messages.disconnected",
          ),
          path: undefined,
        }
      : undefined),
);
const display = computed(() =>
  snapshot.value && hass.value
    ? brewDisplay(i18n.value, hass.value, snapshot.value.state.time_zone)
    : undefined,
);
</script>

<template>
  <RecipeScreen
    :title="i18n.t('brew.report.title')"
    :can-back="canBack"
    :back-label="i18n.t('brew.actions.back')"
    :pending="loading"
    :failure="readError"
    :requires="['expansion']"
    @back="emit('back')"
  >
    <article v-if="snapshot && display" class="report">
      <header>
        <h3>{{ recipeName ?? batchId }}</h3>
        <div>
          <time :datetime="snapshot.state.started_at">{{
            display.time(snapshot.state.started_at)
          }}</time>
        </div>
        <div>
          {{ display.stage(snapshot.report.stage) }}
          <template v-if="!['completed', 'cancelled'].includes(snapshot.report.stage)">
            · {{ i18n.t("brew.report.partial") }}
          </template>
        </div>
      </header>
      <ReportSummary :report="snapshot.report" />
      <ReportCompleteness :report="snapshot.report" />
      <ReportTiming :report="snapshot.report" :state="snapshot.state" />
      <ReportVolumes :report="snapshot.report" />
      <ReportExtract :report="snapshot.report" />
      <ReportBoil :report="snapshot.report" />
      <ReportCooling :report="snapshot.report" />
      <ReportChemistry :report="snapshot.report" :state="snapshot.state" />
      <ReportMetrology :report="snapshot.report" :state="snapshot.state" />
      <footer>
        <ha-button appearance="plain" @click="emit('openJournal')">{{
          i18n.t("brew.journal.title")
        }}</ha-button>
        <ha-button v-if="canOpenBatch" appearance="plain" @click="emit('openBatch')">{{
          i18n.t("brew.report.batch_details")
        }}</ha-button>
      </footer>
    </article>
    <template #after-status>
      <ha-button v-if="readError" @click="refresh">{{ i18n.t("ui.actions.retry") }}</ha-button>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.report header {
  color: var(--secondary-text-color);
}
.report header h3 {
  margin: 0 0 0.3rem;
  color: var(--primary-text-color);
}
.report > :deep(section) {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: 1rem;
}
.report :deep(dl) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, max-content);
  gap: 0.35rem 0.65rem;
  margin-block: 0.55rem;
}
.report :deep(dd) {
  margin: 0;
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.report :deep(.hint) {
  color: var(--secondary-text-color);
  font-size: 0.875em;
}
footer {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-block-start: 0.75rem;
}
</style>
