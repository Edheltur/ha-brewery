<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay } from "../brew-display";
import { stageAppearance } from "../brew-stage-appearance";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewReport } from "../use-brew-report";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import { useReportFormat } from "./report-format";
import { coolingPoints } from "./report-timeline";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { formatting, language, numberFormat, dark } = useRecipeScreenUi();
const { i18n, text, value, timeAxis } = useReportFormat();
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const color = computed(() =>
  dark.value ? stageAppearance("cooling")?.dark : stageAppearance("cooling")?.light,
);
const stage = computed(() => props.report.stages.find(({ stage }) => stage === "cooling"));
const points = computed(() =>
  stage.value ? coolingPoints(stage.value.entered_at, props.report.cooling) : [],
);
const target = computed(() =>
  props.report.cooling_target_c === null
    ? []
    : [{ value: props.report.cooling_target_c, label: text("brew.report.cooling_goal") }],
);
const chiller = computed(() =>
  props.report.chiller_type === null
    ? "—"
    : text(`batch.chiller_types.${props.report.chiller_type}.title`),
);
</script>

<template>
  <section>
    <h3>{{ text("process.stages.cooling.title") }}</h3>
    <dl>
      <dt>{{ text("brew.report.first_temperature") }}</dt>
      <dd>{{ value(points[0]?.y ?? null, "C") }}</dd>
      <template v-if="points.length > 1">
        <dt>{{ text("brew.report.last_temperature") }}</dt>
        <dd>{{ value(points[points.length - 1].y, "C") }}</dd>
      </template>
      <dt>{{ text("brew.fields.cooling_rate") }}</dt>
      <dd>{{ value(report.cooling_c_per_minute, "c_per_min") }}</dd>
      <dt>{{ text("batch.fields.chiller_type") }}</dt>
      <dd>{{ chiller }}</dd>
      <dt>{{ text("batch.fields.use_prechiller") }}</dt>
      <dd>
        {{
          report.use_prechiller === null
            ? "—"
            : i18n.t(report.use_prechiller ? "brew.report.yes" : "brew.report.no")
        }}
      </dd>
      <dt>{{ text("brew.report.cooling_goal") }}</dt>
      <dd>{{ value(report.cooling_target_c, "C") }}</dd>
      <template v-if="points.length === 1">
        <dt>{{ text("brew.report.measurement_time") }}</dt>
        <dd>
          {{ display.duration(points[0].x) }} ·
          {{ display.eventTime(report.cooling[0].occurred_at) }}
        </dd>
      </template>
    </dl>
    <ReportChart
      v-if="points.length > 1"
      :points="points"
      mode="pchip"
      :locale="language"
      :number-format="numberFormat"
      :dark="dark"
      :title="text('brew.measurements.temperature.title')"
      :time-axis="timeAxis('stage')"
      :x-label="text('brew.report.chart_time')"
      :y-label="text('units.temperature.C')"
      y-unit="C"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      :x-max="stage?.elapsed_seconds || undefined"
      :y-annotations="target"
      :color="color"
      :show-values="false"
      :point-details="
        report.cooling.map((reading, index) =>
          [
            display.duration(points[index].x),
            display.eventTime(reading.occurred_at),
            value(reading.temperature_c, 'C'),
          ].join('\n'),
        )
      "
    />
    <ha-expansion-panel v-if="points.length" :header="text('brew.report.chart_values') ?? ''">
      <dl>
        <template v-for="(reading, index) in report.cooling" :key="index">
          <dt>
            {{ display.duration(points[index].x) }} · {{ display.eventTime(reading.occurred_at) }}
          </dt>
          <dd>{{ value(reading.temperature_c, "C") }}</dd>
        </template>
      </dl>
    </ha-expansion-panel>
  </section>
</template>
