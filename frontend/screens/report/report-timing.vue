<script setup lang="ts">
import { computed, ref } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "../use-brew-report";
import { journalDisplay } from "../brew-display";
import BrewJournalFact from "../brew-journal-fact.vue";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import ReportBar from "./report-bar.vue";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { hass, i18n } = useRecipeScreenUi();
const display = computed(() => journalDisplay(i18n.value, hass.value!, props.state.time_zone));
const colors: Record<string, string> = {
  preparation: "#8B949E",
  mashing: "#9474D4",
  lautering: "#359B80",
  pre_boil: "#3784DB",
  boil: "#D65C79",
  cooling: "#38BBD5",
  transfer: "#505866",
};
const finished = computed(() => props.report.stages.filter((stage) => stage.finished));
const segments = computed(() =>
  finished.value.map(({ stage, elapsed_seconds }) => ({
    value: elapsed_seconds,
    color: colors[stage],
  })),
);
const maximum = computed(() => Math.max(0, ...segments.value.map(({ value }) => value)));
const total = computed(() => segments.value.reduce((sum, segment) => sum + segment.value, 0));
const journal = computed(() => new Map(props.state.journal.map((stage) => [stage.stage, stage])));
const ended = computed(() => ["completed", "cancelled"].includes(props.report.stage));
const expanded = ref<Record<string, boolean>>({});
const allExpanded = computed(() => props.report.stages.every(({ stage }) => expanded.value[stage]));
function toggleAll() {
  const next = !allExpanded.value;
  expanded.value = Object.fromEntries(props.report.stages.map(({ stage }) => [stage, next]));
}
function duration(seconds: number | null, signed = false) {
  if (seconds === null) return "—";
  const minutes = Math.round(Math.abs(seconds) / 60);
  const sign = minutes && signed ? (seconds < 0 ? "−" : "+") : "";
  return sign + display.value.duration(minutes * 60);
}
</script>
<template>
  <section>
    <h3>{{ i18n.t("brew.report.timing") }}</h3>
    <dl>
      <dt>{{ i18n.t(ended ? "brew.report.total_duration" : "brew.report.finished_duration") }}</dt>
      <dd>
        {{ ended ? duration(report.elapsed_seconds) : finished.length ? duration(total) : "—" }}
      </dd>
      <dt>{{ i18n.t("brew.fields.started_at") }}</dt>
      <dd><time :datetime="state.started_at">{{ display.time(state.started_at) }}</time></dd>
      <template v-if="ended">
        <dt>{{ i18n.t("brew.report.ended_at") }}</dt>
        <dd>
          <time :datetime="state.stage_started_at">{{ display.time(state.stage_started_at) }}</time>
        </dd>
      </template>
    </dl>
    <ReportBar v-if="finished.length" :segments="segments" :maximum="total" />
    <ha-button v-if="report.stages.length" appearance="plain" @click="toggleAll">
      {{ i18n.t(allExpanded ? "brew.report.collapse_all" : "brew.report.expand_all") }}
    </ha-button>
    <div v-for="(stage, index) in report.stages" :key="stage.stage" class="stage">
      <ha-expansion-panel
        :header="display.stage(stage.stage)"
        :secondary="
          stage.finished ? duration(stage.elapsed_seconds) : i18n.t('brew.report.in_progress')
        "
        :expanded="expanded[stage.stage] ?? false"
        @expanded-changed="expanded[stage.stage] = $event.detail.expanded"
      >
        <ol>
          <li v-if="index === 0">
            <time :datetime="state.started_at">{{ display.time(state.started_at) }}</time>
            <strong>{{ i18n.t("brew.fields.started_at") }}</strong>
          </li>
          <li v-for="row in journal.get(stage.stage)?.entries" :key="row.entry.id">
            <BrewJournalFact :row="row" :display="display" />
          </li>
          <li
            v-for="row in ended && index === report.stages.length - 1
              ? journal.get(report.stage)?.entries
              : []"
            :key="row.entry.id"
          >
            <BrewJournalFact :row="row" :display="display" />
          </li>
        </ol>
      </ha-expansion-panel>
      <p v-if="stage.planned_seconds !== null" class="plan">
        {{ i18n.t("brew.report.plan") }} {{ duration(stage.planned_seconds) }} ·
        {{ i18n.t("brew.report.delta") }} {{ duration(stage.delta_seconds, true) }}
      </p>
      <ReportBar
        v-if="stage.finished"
        :maximum="maximum"
        :segments="[{ value: stage.elapsed_seconds, color: colors[stage.stage] }]"
      />
    </div>
  </section>
</template>
<style scoped>
.stage {
  margin-block: 0.5rem;
}
.plan {
  color: var(--secondary-text-color);
  font-size: 0.875em;
  margin-block: 0.3rem;
}
ol {
  list-style: none;
  padding: 0;
  margin: 0;
}
li {
  display: grid;
  gap: 0.25rem;
  padding-block: 0.4rem;
  border-block-end: 1px solid var(--divider-color);
}
</style>
