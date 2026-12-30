<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { computed, useTemplateRef, watch } from "vue";
import { createQuantityFormatter, massInGrams } from "../../shared/formatting/quantity-format";
import { resolveHourCycle } from "../../shared/formatting/date-time-format";
import { journalDisplay } from "../brew/brew-display";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { Commands } from "../../websocket/models.jsonschema";
import { useReportFormat } from "./report-format";
import type { ReportSnapshot } from "./use-brew-report";

const props = defineProps<{
  snapshot: ReportSnapshot;
  batchReading?: Commands["brewery/batches/get"]["result"];
  action?: "first" | "retry";
  calculation?: "pending" | "checking";
  notice?: string;
  stale: boolean;
}>();
const emit = defineEmits<{ calculate: [] }>();
const { hass, i18n, formatting, language, numberFormat } = useRecipeScreenUi();
const { value } = useReportFormat();
const assessmentFormat = computed(() => hass.value?.locale?.date_format);
const date = computed(
  () =>
    new Intl.DateTimeFormat(assessmentFormat.value === "system" ? undefined : language.value, {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }),
);
const dateParts = {
  DMY: ["day", "month", "year"],
  MDY: ["month", "day", "year"],
  YMD: ["year", "month", "day"],
} as const;
function evaluatedOn(day: string) {
  const instant = new Date(`${day}T00:00:00Z`);
  const order = assessmentFormat.value;
  if (!order || order === "language" || order === "system") return date.value.format(instant);
  const parts = date.value.formatToParts(instant);
  const separator = parts.find(({ type }) => type === "literal")?.value;
  return dateParts[order]
    .map((key) => parts.find(({ type }) => type === key)?.value)
    .join(separator);
}
const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function hopMass(grams: number | null) {
  return (
    quantities.value.quantity(
      grams === null ? null : { value: grams, unit: "g" },
      "ingredientDose",
    ) ?? "—"
  );
}
const authorIbu = computed(
  () =>
    quantities.value.quantity(
      (plan.value?.author_ibu ?? recipe.value?.ibu_estimate)?.value,
      "recipeTarget",
    ) ?? "—",
);
function ibu(estimate?: number) {
  return quantities.value.hopForecast(estimate);
}
const t = (key: string) => i18n.value.translateDynamic(`brew.report.hops.${key}`);
const label = (code: string) => t(code) ?? t("unavailable");
const issueLabel = (code: string) =>
  label(code === "gravity" || code === "evaporation" ? code + "_issue" : code);

const display = computed(() =>
  journalDisplay(i18n.value, formatting.value, props.snapshot.state.time_zone),
);
const observation = computed(() =>
  new Intl.DateTimeFormat(language.value, {
    timeZone: props.snapshot.state.time_zone,
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: resolveHourCycle(formatting.value.timeFormat),
  }).format(new Date(props.snapshot.report.observed_at)),
);
const projection = computed(() => props.snapshot.report.factual_ibu);
const actual = computed(() => projection.value?.actual);
const accepted = computed(() => projection.value?.accepted);
// These inputs are pinned at brew start. Keep a previously joined reading during refresh.
const batch = computed(() => props.batchReading?.batch);
const plan = computed(() =>
  batch.value?.hop_plan_at_start === "plan" ? batch.value.hop_plan : undefined,
);
const recipe = computed(() => {
  const brew = batch.value?.brew;
  return brew && "recipe" in brew ? brew.recipe.beerjson : undefined;
});

function grams(amount?: { value: number; unit: string }) {
  const mass = amount && massInGrams(amount);
  return mass !== undefined && Number.isFinite(mass) && mass >= 0 ? mass : null;
}

const rows = computed(() => {
  const sources = recipe.value?.ingredients.hop_additions ?? [];
  const plannedByIndex = new Map(
    (props.snapshot.report.planned_hops ?? []).map((row) => [row.index, row]),
  );
  const effective = props.batchReading?.effective_recipe?.beerjson.ingredients.hop_additions;
  const effectiveByIndex = new Map(
    plan.value?.additions.map((row, i) => [row.recipe_addition_index, effective?.[i]]),
  );
  const unknownAA = new Set(props.batchReading?.unknown_hop_aa_indices);
  const planned = new Map(plan.value?.additions.map((row) => [row.recipe_addition_index, row]));
  const facts = new Map<number, typeof props.snapshot.report.additions>();
  for (const entry of props.snapshot.report.additions) {
    if (entry.ingredient_kind !== "hop") continue;
    const index = entry.recipe_addition_index;
    const group = facts.get(index) ?? [];
    group.push(entry);
    facts.set(index, group);
  }
  const portions = new Map(actual.value?.contributions?.map((row) => [row.index, row]));
  const indices = new Set([
    ...sources.keys(),
    ...plannedByIndex.keys(),
    ...planned.keys(),
    ...facts.keys(),
    ...portions.keys(),
  ]);
  return [...indices]
    .sort((a, b) => a - b)
    .map((index) => {
      const source = sources[index];
      const dose = planned.get(index);
      const pin = dose?.package_id ? plan.value?.packages[dose.package_id] : undefined;
      const factGroup = facts.get(index);
      const fact = factGroup?.length === 1 ? factGroup[0] : undefined;
      const replacement = fact && "actual_hop" in fact ? fact.actual_hop : undefined;
      const portion = portions.get(index);
      const reference = plannedByIndex.get(index);
      const planAA = dose
        ? unknownAA.has(index)
          ? undefined
          : effectiveByIndex.get(index)?.alpha_acid?.value
        : source?.alpha_acid?.value;
      const timing = source?.timing;
      const use = timing?.use && i18n.value.translateDynamic(`recipe.composition.${timing.use}`);
      const time = timing?.time && display.value.quantity(timing.time);
      return {
        index,
        name: reference?.name ?? dose?.variety ?? source?.name ?? replacement?.variety,
        factName: replacement?.variety,
        timing: [use, time].filter(Boolean).join(" · "),
        original: grams(source?.amount),
        planned: grams(
          reference?.amount ??
            (batch.value?.hop_plan_at_start === "plan" ? undefined : source?.amount),
        ),
        actual: portion?.grams ?? grams(fact?.amount),
        planAA,
        factAA: replacement
          ? replacement.declared_aa_pct
          : (portion?.aa_pct ?? (fact ? pin?.passport.facts.declared_aa_pct : undefined)),
        portion,
        pin,
      };
    });
});
const limitations = computed(() => [
  ...new Set(
    [
      ...(actual.value?.issues ?? []),
      actual.value?.reason,
      projection.value?.calculation?.reason === "already_calculated"
        ? undefined
        : projection.value?.calculation?.reason,
    ].filter((code): code is string => Boolean(code)),
  ),
]);
const button = useTemplateRef<HTMLElement>("button");
const status = useTemplateRef<HTMLElement>("status");
watch(
  () => Boolean(props.action || props.calculation),
  (action) => {
    const control = button.value;
    if (
      !action &&
      control &&
      (control.getRootNode() as Document | ShadowRoot).activeElement === control
    ) {
      status.value?.focus({ preventScroll: true });
    }
  },
);
function calculate() {
  status.value?.focus({ preventScroll: true });
  emit("calculate");
}
const showCalculation = useDelayedPending(() => props.calculation === "pending");
const actionLabel = computed<"first" | "retry">((previous) => props.action ?? previous ?? "first");
</script>

<template>
  <section
    class="report-hops"
    aria-labelledby="report-hops-heading"
    :aria-busy="Boolean(calculation)"
  >
    <h3 id="report-hops-heading">{{ t("title") }}</h3>
    <dl>
      <dt>{{ t("accepted") }}</dt>
      <dd>{{ ibu(accepted?.baseline_ibu) }}</dd>
      <dt>{{ t("actual") }}</dt>
      <dd>{{ ibu(actual?.ibu_42) }}</dd>
    </dl>
    <p v-if="stale" class="hint">{{ i18n.t("brew.report.snapshot_stale") }}</p>
    <p v-if="actual?.status === 'partial'">{{ t("partial") }}</p>
    <p
      v-if="
        actual?.model_version &&
        accepted?.model_version &&
        actual.model_version !== accepted.model_version
      "
    >
      {{ t("incompatible_model_versions_without_pinned_forecast_inputs") }}
    </p>
    <p v-else-if="!accepted">{{ t("no_accepted_forecast") }}</p>
    <p class="hint">{{ t("estimate") }}</p>
    <table v-if="rows.length">
      <thead>
        <tr>
          <th scope="col">{{ t("addition") }}</th>
          <th scope="col">{{ t("plan") }}</th>
          <th scope="col">{{ t("fact") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.index">
          <th scope="row">
            {{ row.name ?? `#${row.index + 1}` }}
            <small v-if="row.factName && row.factName !== row.name">{{ row.factName }}</small>
            <small v-if="row.timing">{{ row.timing }}</small>
          </th>
          <td>
            {{ hopMass(row.planned)
            }}<small v-if="row.planAA !== undefined">{{ value(row.planAA, "%") }} AA</small>
          </td>
          <td>
            {{ hopMass(row.actual)
            }}<small v-if="row.factAA !== undefined">{{ value(row.factAA, "%") }} AA</small>
          </td>
        </tr>
      </tbody>
    </table>
    <ha-expansion-panel :header="t('basis') ?? ''">
      <dl>
        <dt>{{ t("author") }}</dt>
        <dd>
          {{ authorIbu }}
        </dd>
        <template v-if="plan?.target_ibu !== undefined">
          <dt>{{ t("original_target") }}</dt>
          <dd>{{ ibu(plan.target_ibu) }}</dd>
        </template>
        <template v-if="projection?.at_start">
          <dt>{{ t("at_start") }}</dt>
          <dd>
            {{ ibu(projection.at_start.baseline_ibu) }}
          </dd>
        </template>
        <dt>{{ t("malt") }}</dt>
        <dd>{{ ibu(actual?.malt_ibu) }}</dd>
      </dl>
      <dl v-if="accepted?.range">
        <dt>{{ t("plan_range") }}</dt>
        <dd>
          <template
            v-if="accepted.range.lower_ibu !== undefined && accepted.range.upper_ibu !== undefined"
          >
            {{ quantities.hopForecastRange(accepted.range.lower_ibu, accepted.range.upper_ibu) }}
          </template>
          <template v-else>{{ i18n.t("hop_plan.range_unavailable") }}</template>
          · {{ accepted.range.coverage }}
          <template v-if="accepted.range.reason">
            · {{ i18n.t(`hop_plan.${accepted.range.reason}`) }}</template
          >
        </dd>
      </dl>
      <dl v-if="actual?.inputs">
        <template v-for="(input, key) in actual.inputs" :key="key">
          <dt>
            {{ t(key) }}<small v-if="input.source">{{ label(input.source) }}</small>
            <small v-if="input.issue">{{ issueLabel(input.issue) }}</small>
          </dt>
          <dd>{{ value(input.value, key === "gravity" ? "sg" : key === "ph" ? "ph" : "l") }}</dd>
        </template>
      </dl>
      <template v-if="projection?.fermenters?.length">
        <h4>{{ t("fermenter_forecast") }}</h4>
        <p class="hint">
          {{ t("observed_at") }}
          <time :datetime="snapshot.report.observed_at">{{ observation }}</time>
        </p>
        <p class="hint">{{ t("storage_assumption") }}</p>
        <div
          v-for="(fermenter, index) in projection.fermenters"
          :key="fermenter.id"
          class="portion fermenter-forecast"
        >
          <strong>{{ fermenter.name ?? `#${index + 1}` }}</strong>
          <p v-if="fermenter.today_ibu === undefined" class="hint">{{ t("age_unavailable") }}</p>
          <dl v-else>
            <template v-if="fermenter.in_30_days_ibu !== undefined">
              <dt>{{ t("at_observation") }}</dt>
              <dd>{{ ibu(fermenter.today_ibu) }}</dd>
              <dt>{{ t("in_30_days") }}</dt>
              <dd>{{ ibu(fermenter.in_30_days_ibu) }}</dd>
            </template>
            <template v-else>
              <dt>{{ t("age_plateau") }}</dt>
              <dd>{{ ibu(fermenter.today_ibu) }}</dd>
            </template>
          </dl>
        </div>
      </template>
      <div v-for="row in rows" :key="row.index" class="portion">
        <strong>{{ row.name ?? `#${row.index + 1}` }}</strong>
        <dl>
          <dt>{{ t("recipe_dose") }}</dt>
          <dd>{{ hopMass(row.original) }}</dd>
          <template v-if="row.pin">
            <dt>{{ t("package_date") }}</dt>
            <dd>{{ evaluatedOn(row.pin.evaluated_on) }}</dd>
            <dt>F</dt>
            <dd>
              {{
                row.pin.aging ? quantities.number(row.pin.aging.factor, "1", "hopAgingFactor") : "—"
              }}
            </dd>
          </template>
          <template v-if="row.portion">
            <dt>{{ t("package_date_fact") }}</dt>
            <dd>{{ evaluatedOn(row.portion.evaluated_on) }}</dd>
            <dt>{{ t("boil_minute") }}</dt>
            <dd>{{ display.duration(Math.round(row.portion.minute * 60)) }}</dd>
            <dt>{{ t("remaining_aa") }}</dt>
            <dd>{{ value(row.portion.remaining_aa_pct, "%") }}</dd>
            <dt>{{ t("contribution") }}</dt>
            <dd>{{ ibu(row.portion.ibu) }}</dd>
          </template>
        </dl>
      </div>
    </ha-expansion-panel>
    <ul v-if="limitations.length" class="hint">
      <li v-for="code in limitations" :key="code">
        {{ issueLabel(code) }}
      </li>
    </ul>
    <p ref="status" role="status" tabindex="-1" class="status">
      {{ notice ? label(notice) : "" }}
    </p>
    <ha-button
      v-if="action || calculation"
      ref="button"
      :disabled="!action"
      :loading.prop="showCalculation"
      :aria-busy="Boolean(calculation)"
      @click="calculate"
    >
      {{ t(actionLabel) }}
    </ha-button>
  </section>
</template>

<style scoped>
.report-hops {
  overflow-wrap: anywhere;
}
table {
  border-collapse: collapse;
  table-layout: fixed;
  inline-size: 100%;
  margin-block: var(--ha-space-2, 8px);
}
th,
td {
  border-block-end: 1px solid var(--divider-color);
  padding-block: var(--ha-space-2, 8px);
  padding-inline-end: var(--ha-space-1, 4px);
  text-align: start;
  vertical-align: top;
}
th:first-child {
  inline-size: 46%;
}
td {
  font-variant-numeric: tabular-nums;
}
small {
  display: block;
  font-size: inherit;
  color: var(--secondary-text-color);
}
.portion {
  border-block-start: 1px solid var(--divider-color);
  padding-block-start: var(--ha-space-2, 8px);
}
.status:empty {
  margin: 0;
}
</style>
