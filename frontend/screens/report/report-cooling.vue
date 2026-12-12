<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewReport } from "../use-brew-report";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import { useReportFormat } from "./report-format";
import { coolingPoints } from "./report-timeline";

const props = defineProps<{ report: BrewReport }>();
const { hass } = useRecipeScreenUi();
const { i18n, text, value } = useReportFormat();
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
      <dd>{{ value(points[0]?.y ?? null, text("units.temperature.C")) }}</dd>
      <template v-if="points.length > 1">
        <dt>{{ text("brew.report.last_temperature") }}</dt>
        <dd>{{ value(points[points.length - 1].y, text("units.temperature.C")) }}</dd>
      </template>
      <dt>{{ text("brew.fields.cooling_duration") }}</dt>
      <dd>
        {{ stage?.finished ? value(stage.elapsed_seconds, text("brew.report.seconds")) : "—" }}
      </dd>
      <dt>{{ text("brew.fields.cooling_rate") }}</dt>
      <dd>{{ value(report.cooling_c_per_minute, text("brew.report.c_per_min")) }}</dd>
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
      <dd>{{ value(report.cooling_target_c, text("units.temperature.C")) }}</dd>
      <template v-if="points.length === 1">
        <dt>{{ text("brew.report.chart_time") }}</dt>
        <dd>{{ value(points[0].x, "1") }}</dd>
      </template>
    </dl>
    <ReportChart
      v-if="points.length > 1"
      :points="points"
      mode="pchip"
      :locale="hass?.language ?? 'en'"
      :number-format="hass?.locale?.number_format"
      :dark="hass?.themes?.darkMode ?? false"
      :title="text('brew.measurements.temperature.title')"
      :x-label="text('brew.report.chart_time')"
      :y-label="text('units.temperature.C')"
      :values-label="text('brew.report.chart_values')"
      :unavailable-label="text('ui.states.unavailable')"
      :x-min="0"
      :y-annotations="target"
      color="#38BBD5"
    />
  </section>
</template>
