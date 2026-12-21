<script setup lang="ts">
import { seriesColor } from "../brew/brew-stage-appearance";
import { computed } from "vue";
import ContextMessage from "../../shared/components/context-message.vue";
import ReportChart from "../../shared/charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay, warningDescription, type JournalEntry } from "../brew/brew-display";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewReport } from "./use-brew-report";
import { metrologyXAxis, pairedCoordinates } from "./report-metrology";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { formatting, language, numberFormat, dark } = useRecipeScreenUi();
const { i18n, value } = useReportFormat();
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const entries = computed(
  () =>
    new Map(
      props.state.journal.flatMap((stage) =>
        stage.entries.map((row) => [row.entry.id, row] as const),
      ),
    ),
);
const groups = computed(() =>
  props.report.wcf.map((group) => ({
    group,
    key: JSON.stringify([group.hydrometer, group.refractometer]),
    rows: group.samples.map((sample, index) => {
      const hydrometer = entries.value.get(sample.hydrometer_entry_id);
      const refractometer = entries.value.get(sample.refractometer_entry_id);
      const hydrometerContext = context(hydrometer);
      const refractometerContext = context(refractometer);
      return {
        sample,
        number: index + 1,
        key: JSON.stringify([sample.hydrometer_entry_id, sample.refractometer_entry_id]),
        coordinates: pairedCoordinates(sample, group.applied_wcf),
        hydrometer: source(hydrometer, "hydrometer"),
        refractometer: source(refractometer, "refractometer", sample.refractometer_brix_before_wcf),
        diagnostics: {
          hydrometer: hydrometer ? display.value.densityMessages(hydrometer) : [],
          refractometer:
            refractometer && refractometer !== hydrometer
              ? display.value.densityMessages(refractometer)
              : [],
        },
        hydrometerContext,
        refractometerContext,
        sharedContext:
          hydrometerContext && hydrometerContext.key === refractometerContext?.key
            ? hydrometerContext.text
            : undefined,
      };
    }),
  })),
);

function instrument(name: string) {
  return i18n.value.translateDynamic(`instruments.${name}.title`) ?? name;
}

function source(
  row: JournalEntry | undefined,
  kind: "hydrometer" | "refractometer",
  compensatedBrix?: number,
) {
  const entry = row?.entry;
  const reading =
    entry?.type === "sample"
      ? entry[kind]
      : entry?.type === "measurement" && entry.metric === "density"
        ? entry
        : undefined;
  if (!row || !reading) return { original: "—", temperature: undefined };

  const original = display.value.sourceReading(
    row,
    reading.value,
    entry?.type === "sample" ? kind : undefined,
  );
  // If the displayed value is rounded, the primary reading still carries information.
  const repeatsOriginal =
    reading.value.unit === "brix" &&
    reading.value.value === compensatedBrix &&
    original === value(compensatedBrix, "brix");
  const temperature =
    "temperature" in reading ? display.value.quantity(reading.temperature) : undefined;
  return { original: repeatsOriginal ? undefined : original, temperature };
}

function context(row: JournalEntry | undefined) {
  if (!row) return;
  const { entry } = row;
  const checkpoint = "checkpoint" in entry ? entry.checkpoint : undefined;
  return {
    key: JSON.stringify([entry.stage, checkpoint ?? null]),
    text: [
      display.value.stage(entry.stage),
      checkpoint
        ? (i18n.value.translateDynamic(`brew.checkpoints.${checkpoint}.title`) ?? checkpoint)
        : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

function factor(amount: number) {
  return value(amount, "wcf");
}

const instrumentKinds = ["hydrometer", "refractometer"] as const;
const zeroLine = [{ value: 0 }];

function pointDetails(row: (typeof groups.value)[number]["rows"][number]) {
  const { number, sharedContext, hydrometerContext, refractometerContext, sample, coordinates } =
    row;
  return [
    `#${value(number, "count")}${sharedContext ? ` · ${sharedContext}` : ""}`,
    `${i18n.value.t("brew.report.metrology.hydrometer")} · ${value(sample.hydrometer_plato, "plato")}${sharedContext ? "" : ` · ${hydrometerContext?.text ?? "—"}`}`,
    `${i18n.value.t("brew.report.metrology.corrected_optical")} · ${value(coordinates.refractometer, "plato")}${sharedContext ? "" : ` · ${refractometerContext?.text ?? "—"}`}`,
    value(coordinates.y, "plato", true),
  ].join("\n");
}
const chartGroups = computed(() =>
  groups.value.map((group) => ({
    ...group,
    points: group.rows.map(({ coordinates: { x, y } }) => ({ x, y })),
    pointDetails: group.rows.map(pointDetails),
    xAxis: group.rows.length
      ? metrologyXAxis(group.rows.map(({ coordinates }) => coordinates.x))
      : undefined,
  })),
);
</script>

<template>
  <section class="metrology">
    <h3>{{ i18n.t("brew.report.metrology.title") }}</h3>
    <p class="hint">{{ i18n.t("brew.report.metrology.note") }}</p>
    <p v-if="!groups.length">{{ i18n.t("brew.report.metrology.empty") }}</p>
    <div
      v-for="{ group, key, rows, points, pointDetails, xAxis } in chartGroups"
      :key="key"
      class="instrument-group"
    >
      <h4>{{ instrument(group.hydrometer) }} / {{ instrument(group.refractometer) }}</h4>
      <dl class="instrument-summary">
        <dt>{{ i18n.t("brew.report.metrology.applied") }}</dt>
        <dd>{{ factor(group.applied_wcf) }}</dd>
        <dt>{{ i18n.t("brew.report.metrology.average") }}</dt>
        <dd>{{ factor(group.average) }}</dd>
        <dt>{{ i18n.t("brew.report.metrology.range") }}</dt>
        <dd>{{ factor(group.minimum) }}–{{ factor(group.maximum) }}</dd>
        <dt>{{ i18n.t("brew.report.metrology.count") }}</dt>
        <dd>{{ value(group.count, "count") }}</dd>
      </dl>
      <ReportChart
        v-if="xAxis"
        :points="points"
        :point-details="pointDetails"
        :show-values="false"
        :x-min="xAxis.min"
        :x-max="xAxis.max"
        :x-ticks="{ stepSize: xAxis.stepSize, maximumFractionDigits: 1 }"
        symmetric-y
        y-unit="plato"
        y-tick-unit="°P"
        mode="scatter"
        :color="seriesColor('difference', dark)"
        :locale="language"
        :number-format="numberFormat"
        :dark="dark"
        :title="i18n.t('brew.report.metrology.chart') ?? ''"
        :x-label="i18n.t('brew.report.metrology.mean_density') ?? ''"
        :y-label="i18n.t('brew.report.metrology.difference') ?? ''"
        :values-label="i18n.t('brew.report.metrology.values') ?? ''"
        :unavailable-label="i18n.t('brew.report.metrology.chart_unavailable') ?? ''"
        :y-annotations="zeroLine"
      />
      <p class="hint">{{ i18n.t("brew.report.metrology.sign") }}</p>
      <ha-expansion-panel :header="i18n.t('brew.report.metrology.pairs') ?? ''">
        <ul class="pairs" role="list">
          <li v-for="row in rows" :key="row.key">
            <p class="pair-heading">
              <strong
                >{{ i18n.t("brew.report.metrology.pair") }} #{{
                  value(row.number, "count")
                }}</strong
              >
              <span v-if="row.sharedContext">{{ row.sharedContext }}</span>
            </p>
            <dl class="pair-values">
              <div v-for="kind in instrumentKinds" :key="kind" class="pair-instrument">
                <dt>{{ i18n.t(`brew.report.metrology.${kind}`) }}</dt>
                <dd class="pair-value">
                  {{
                    kind === "hydrometer"
                      ? value(row.sample.hydrometer_plato, "plato")
                      : value(row.sample.refractometer_brix_before_wcf, "brix")
                  }}
                </dd>
                <dd class="hint pair-source">
                  <template v-if="row[kind].original">{{ row[kind].original }}</template>
                  <template v-if="row[kind].original && row[kind].temperature"> · </template>
                  {{ row[kind].temperature }}
                  <div v-if="!row.sharedContext" class="pair-context">
                    {{
                      (kind === "hydrometer" ? row.hydrometerContext : row.refractometerContext)
                        ?.text ?? "—"
                    }}
                  </div>
                  <ContextMessage
                    v-for="message in row.diagnostics[kind]"
                    :key="message.code"
                    :code="message.code"
                    severity="warning"
                    inline
                    quiet
                    :description="warningDescription(i18n, message.description)"
                    >{{ message.text }}</ContextMessage
                  >
                </dd>
              </div>
              <div class="pair-metric">
                <dt>{{ i18n.t("brew.report.metrology.observed") }}</dt>
                <dd class="pair-value">{{ factor(row.sample.wcf) }}</dd>
              </div>
              <div class="pair-metric">
                <dt>{{ i18n.t("brew.report.metrology.pair_difference") }}</dt>
                <dd class="pair-value">{{ value(row.coordinates.y, "plato", true) }}</dd>
              </div>
            </dl>
          </li>
        </ul>
        <p class="hint pair-method">{{ i18n.t("brew.report.metrology.pair_method") }}</p>
      </ha-expansion-panel>
    </div>
  </section>
</template>

<style scoped>
.metrology,
.instrument-group {
  min-inline-size: 0;
}
.instrument-group {
  container-type: inline-size;
}
.instrument-group + .instrument-group {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: var(--ha-space-4, 16px);
}
.instrument-group h4,
.instrument-group dd {
  overflow-wrap: break-word;
}
.pairs {
  container-type: inline-size;
  list-style: none;
  padding: 0;
  margin: 0;
}
.pairs li {
  border-block-start: 1px solid var(--divider-color);
  padding-block: var(--ha-space-1, 4px);
}
.pair-heading {
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--ha-space-3, 12px);
  margin: 0 0 var(--ha-space-1, 4px);
}
.pair-values {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 var(--ha-space-3, 12px);
  text-align: start;
  margin: 0;
}
.pair-values dd {
  margin: 0;
}
.pair-instrument {
  display: grid;
  grid-template-rows: subgrid;
  grid-row: span 3;
  padding-block-end: var(--ha-space-1, 4px);
}
.pair-metric {
  grid-column: 1 / -1;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  column-gap: var(--ha-space-2, 8px);
}
.pair-values dt {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
.pair-value {
  color: var(--primary-text-color);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.pair-source {
  line-height: 1.25;
}
.pair-method {
  border-block-start: 1px solid var(--divider-color);
  margin: 0;
  padding-block-start: var(--ha-space-1, 4px);
}
.pairs {
  overflow-wrap: break-word;
}
@container (inline-size < 13em) {
  .metrology .instrument-group > .instrument-summary {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 0;
  }
  .instrument-summary dd {
    text-align: start;
  }
  .instrument-summary dd + dt {
    margin-block-start: var(--ha-space-2, 8px);
  }
}
@container (inline-size < 17em) {
  .pair-values {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
