<script setup lang="ts">
import { computed } from "vue";
import ReportChart from "../../charts/report-chart.vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay, type JournalEntry } from "../brew-display";
import { useRecipeScreenUi } from "../recipe-screen-ui";
import type { BrewReport } from "../use-brew-report";
import { pairedCoordinates } from "./report-metrology";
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
    rows: group.samples.map((sample, index) => ({
      sample,
      number: index + 1,
      coordinates: pairedCoordinates(sample, group.applied_wcf),
      hydrometer: entries.value.get(sample.hydrometer_entry_id),
      refractometer: entries.value.get(sample.refractometer_entry_id),
    })),
  })),
);

function instrument(name: string) {
  return i18n.value.translateDynamic(`instruments.${name}.title`) ?? name;
}

function source(row: JournalEntry | undefined, kind: "hydrometer" | "refractometer") {
  const entry = row?.entry;
  const reading =
    entry?.type === "sample"
      ? entry[kind]
      : entry?.type === "measurement" && entry.metric === "density"
        ? entry
        : undefined;
  if (!row || !reading) return "—";
  return [
    display.value.sourceReading(row, reading.value, entry?.type === "sample" ? kind : undefined),
    "temperature" in reading ? display.value.quantity(reading.temperature) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

function context(row: JournalEntry | undefined) {
  if (!row) return "—";
  return [
    display.value.stage(row.entry.stage),
    display.value.label(row),
    display.value.time(row.entry.occurred_at),
  ].join(" · ");
}

function factor(amount: number) {
  return value(amount, "wcf");
}

const zeroLine = [{ value: 0 }];

function pointDetails(row: (typeof groups.value)[number]["rows"][number]) {
  const { number, hydrometer, sample, coordinates } = row;
  return [
    `#${value(number, "count")} · ${context(hydrometer)}`,
    `${i18n.value.t("brew.report.metrology.hydrometer")} · ${value(sample.hydrometer_plato, "plato")}`,
    `${i18n.value.t("brew.report.metrology.corrected_optical")} · ${value(coordinates.refractometer, "plato")}`,
    value(coordinates.y, "plato", true),
  ].join("\n");
}
const chartGroups = computed(() =>
  groups.value.map((group) => ({
    ...group,
    points: group.rows.map(({ coordinates: { x, y } }) => ({ x, y })),
    pointDetails: group.rows.map(pointDetails),
  })),
);
</script>

<template>
  <section class="metrology">
    <h3>{{ i18n.t("brew.report.metrology.title") }}</h3>
    <p class="hint">{{ i18n.t("brew.report.metrology.note") }}</p>
    <p v-if="!groups.length">{{ i18n.t("brew.report.metrology.empty") }}</p>
    <div
      v-for="{ group, key, rows, points, pointDetails } in chartGroups"
      :key="key"
      class="instrument-group"
    >
      <h4>{{ instrument(group.hydrometer) }} / {{ instrument(group.refractometer) }}</h4>
      <dl>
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
        v-if="rows.length"
        :points="points"
        :point-details="pointDetails"
        :show-values="false"
        symmetric-y
        y-unit="plato"
        mode="scatter"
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
      <details>
        <summary>{{ i18n.t("brew.report.metrology.pairs") }}</summary>
        <div
          class="pairs table-region"
          tabindex="0"
          role="region"
          :aria-label="i18n.t('brew.report.metrology.pairs')"
        >
          <table>
            <thead>
              <tr>
                <th scope="col">{{ i18n.t("brew.report.metrology.pair") }}</th>
                <th scope="col">{{ i18n.t("brew.report.metrology.hydrometer") }}</th>
                <th scope="col">{{ i18n.t("brew.report.metrology.refractometer") }}</th>
                <th scope="col">{{ i18n.t("brew.report.metrology.observed") }}</th>
                <th scope="col">{{ i18n.t("brew.report.metrology.difference") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.sample.hydrometer_entry_id">
                <th scope="row">#{{ value(row.number, "count") }}</th>
                <td>
                  {{ value(row.sample.hydrometer_plato, "plato") }}
                  <div class="hint">
                    {{ i18n.t("brew.report.metrology.source") }}:
                    {{ source(row.hydrometer, "hydrometer") }}
                  </div>
                  <div class="hint">{{ context(row.hydrometer) }}</div>
                </td>
                <td>
                  {{ value(row.sample.refractometer_brix_before_wcf, "brix") }}
                  <div class="hint">
                    {{ i18n.t("brew.report.metrology.source") }}:
                    {{ source(row.refractometer, "refractometer") }}
                  </div>
                  <div class="hint">{{ context(row.refractometer) }}</div>
                </td>
                <td>{{ factor(row.sample.wcf) }}</td>
                <td>{{ value(row.coordinates.y, "plato", true) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    </div>
  </section>
</template>

<style scoped>
.metrology,
.instrument-group {
  min-inline-size: 0;
}
.instrument-group + .instrument-group {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: 1rem;
}
.instrument-group h4,
.instrument-group dd {
  overflow-wrap: break-word;
}
.pairs {
  overflow-x: auto;
  max-inline-size: 100%;
  margin-block-start: 0.75rem;
}
.pairs table {
  width: 100%;
  border-collapse: collapse;
  text-align: start;
}
.pairs caption,
.pairs th,
.pairs td {
  text-align: start;
  vertical-align: top;
  padding: 0.35rem;
}
.pairs th,
.pairs td {
  border-block-end: 1px solid var(--divider-color);
}
.pairs td {
  min-inline-size: 5rem;
  font-variant-numeric: tabular-nums;
  overflow-wrap: break-word;
}
</style>
