<script setup lang="ts">
import { computed } from "vue";
import HopRangeResult from "../../hop-range-result.vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { massInGrams } from "../../../../shared/formatting/quantity-format";
import { hopAgingReason, samePassportValue } from "../../../hops/hop-passport";
import type { Commands } from "../../../../websocket/models.jsonschema";
import { useHopPlanFormat } from "./use-hop-plan-format";

type Batch = Commands["brewery/batches/get"]["result"];
type PackageSnapshot =
  Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"]["packages"][string];
const props = defineProps<{ batch: Batch }>();
const { i18n } = useRecipeScreenUi();
const { t, quantities, summaryDose, snapshotBasis, ibuText, timing, quantity } = useHopPlanFormat();
const summary = computed(() => {
  const recipe =
    props.batch.effective_recipe ??
    ("recipe" in props.batch.batch.brew ? props.batch.batch.brew.recipe : undefined);
  return recipe?.beerjson.ingredients.hop_additions ?? [];
});
const saved = computed(() => props.batch.batch.hop_plan);
const historical = computed(() => "recipe" in props.batch.batch.brew);
const referenceOnly = computed(
  () =>
    props.batch.hop_plan_outdated ||
    (historical.value && props.batch.batch.hop_plan_at_start !== "plan"),
);
const activePlan = computed(() => (referenceOnly.value ? undefined : saved.value));
const correction = computed(() =>
  historical.value && activePlan.value ? props.batch.batch.hop_correction : undefined,
);
const summaryForecast = computed(() => props.batch.effective_hop_ibu);
const summaryTarget = computed(() =>
  correction.value ? activePlan.value?.forecast?.baseline_ibu : activePlan.value?.target_ibu,
);
const summaryBasis = computed(() => correction.value?.forecast ?? activePlan.value?.forecast);
const knownIssues = computed(() => {
  const reason = activePlan.value?.unavailable_reason;
  return reason && reason !== "manual_plan"
    ? i18n.value.translateOptional(`hop_plan.${reason}`)
    : undefined;
});
const activeSnapshots = computed(() =>
  summaryGroups.value.flatMap(({ rows }) =>
    rows.flatMap(({ index, hop, snapshot }) => (snapshot ? [{ index, hop, snapshot }] : [])),
  ),
);

const referenceRows = computed(() => {
  const plan = referenceOnly.value ? saved.value : undefined;
  return (plan?.additions ?? []).map((dose) => ({
    dose,
    timing: timing(plan?.basis?.additions?.[dose.recipe_addition_index] ?? {}),
    snapshot: dose.package_id ? plan?.packages[dose.package_id] : undefined,
  }));
});

type Hop = (typeof summary.value)[number];
type SummaryRow = { index: number; hop: Hop; original?: Hop; snapshot?: PackageSnapshot };
type SummaryGroup = {
  index: number;
  use: NonNullable<Hop["timing"]>["use"];
  step: number | undefined;
  rows: SummaryRow[];
  total: number | undefined;
};
const summaryGroups = computed(() => {
  const brew = props.batch.batch.brew;
  const originals = "recipe" in brew ? brew.recipe.beerjson.ingredients.hop_additions : undefined;
  const packages = new Map(
    activePlan.value?.additions.map(({ recipe_addition_index, package_id }) => [
      recipe_addition_index,
      package_id,
    ]),
  );
  const groups: SummaryGroup[] = [];
  for (const [index, hop] of summary.value.entries()) {
    const { use, step } = hop.timing ?? {};
    const previous = groups.at(-1);
    const group =
      previous && previous.use === use && previous.step === step
        ? previous
        : { index, use, step, rows: [], total: 0 };
    if (group !== previous) groups.push(group);
    const grams = hop.amount && massInGrams(hop.amount);
    group.total =
      group.total === undefined || grams === undefined ? undefined : group.total + grams;
    const id = packages.get(index);
    group.rows.push({
      index,
      hop,
      original: originals?.[index] ?? props.batch.hop_editor_rows?.[index]?.original,
      snapshot: id ? activePlan.value?.packages[id] : undefined,
    });
  }
  return groups;
});

function changedDose(hop: Hop, original: Hop) {
  const grams = hop.amount && massInGrams(hop.amount);
  const originalGrams = original.amount && massInGrams(original.amount);
  if (grams !== undefined && originalGrams !== undefined) return grams !== originalGrams;
  return !samePassportValue(hop.amount, original.amount);
}

function snapshotAA(snapshot: PackageSnapshot) {
  const label = snapshot.passport.facts.declared_aa_pct;
  if (label === undefined) return t("hop_passport.unknown_aa");
  const remaining = snapshot.aging?.remaining_aa;
  const aa = (value: number) => quantities.value.number(value, "%", "hopRemainingAlpha");
  return `AA ${aa(label)}${remaining == null ? "" : ` → ${aa(remaining * 100)}`}%`;
}

function snapshotIssue(snapshot: PackageSnapshot) {
  if (snapshot.aging) return;
  const reason = hopAgingReason(snapshot.unavailable_reason);
  return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
}
</script>

<template>
  <div class="hop-summary">
    <div v-if="summaryForecast !== undefined" class="summary-bitterness">
      <div>
        <div>{{ t("hop_plan.summary_forecast") }}</div>
        <strong>{{ ibuText(summaryForecast) }}</strong>
      </div>
      <div v-if="summaryTarget !== undefined">
        <div>{{ t(correction ? "hop_plan.refinement_target" : "hop_plan.summary_target") }}</div>
        <strong>{{ ibuText(summaryTarget) }}</strong>
        <small v-if="correction">{{ t("hop_plan.start_forecast") }}</small>
      </div>
    </div>
    <p v-else>{{ t(activePlan ? "hop_plan.summary_manual" : "hop_plan.summary_recipe") }}</p>
    <p v-if="knownIssues">{{ knownIssues }}</p>
    <p v-if="referenceOnly && saved">
      {{ t(batch.hop_plan_outdated ? "hop_plan.summary_outdated" : "hop_plan.reference") }}
    </p>
    <HopRangeResult
      v-if="summaryForecast !== undefined && batch.effective_hop_range"
      :range="batch.effective_hop_range"
      :markers="{ forecast: summaryForecast, target: summaryTarget }"
    />

    <div v-for="group in summaryGroups" :key="group.index" class="summary-group">
      <h4 class="summary-line">
        <span>
          {{ group.use ? t(`recipe.composition.${group.use}`) : t("hop_plan.unknown_stage") }}
          <template v-if="group.step !== undefined">
            · {{ t("recipe.composition.step", { value: group.step }) }}
          </template>
        </span>
        <span v-if="group.total !== undefined">
          {{ summaryDose({ unit: "g", value: group.total }) }}
        </span>
      </h4>
      <div v-for="row in group.rows" :key="row.index" class="summary-line">
        <div>
          <strong>{{ row.hop.name }}</strong>
          <small>{{ timing(row.hop, true) || t("hop_plan.unknown_timing") }}</small>
          <small v-if="row.snapshot">{{ snapshotAA(row.snapshot) }}</small>
          <small v-if="row.snapshot && snapshotIssue(row.snapshot)">
            {{ snapshotIssue(row.snapshot) }}
          </small>
        </div>
        <div>
          <strong>{{ summaryDose(row.hop.amount) }}</strong>
          <small
            v-if="
              row.original &&
              (changedDose(row.hop, row.original) || row.hop.name !== row.original.name)
            "
          >
            {{
              t("hop_plan.summary_recipe_dose", {
                dose:
                  row.hop.name === row.original.name
                    ? summaryDose(row.original.amount)
                    : `${row.original.name} · ${summaryDose(row.original.amount)}`,
              })
            }}
          </small>
        </div>
      </div>
    </div>

    <ha-expansion-panel
      v-if="summaryBasis || activeSnapshots.length || (referenceOnly && saved)"
      :header="t('hop_plan.basis')"
    >
      <p v-if="summaryBasis">
        {{ summaryBasis.model_version }} · {{ t("hop_plan.beer_age_assumption") }}
      </p>
      <p v-if="batch.effective_hop_range">{{ t("hop_plan.saved_range_basis") }}</p>
      <p v-for="{ index, hop, snapshot } in activeSnapshots" :key="index">
        <strong>{{ hop.name }}</strong>
        <template v-if="timing(hop)"> · {{ timing(hop) }}</template>
        · {{ snapshotBasis(snapshot) }}
      </p>
      <template v-if="referenceOnly && saved">
        <h4>{{ t("hop_plan.reference_details") }}</h4>
        <p v-if="saved.forecast">
          {{ t("hop_plan.saved_forecast") }} · {{ ibuText(saved.forecast.baseline_ibu) }} ·
          {{ saved.forecast.model_version }}
        </p>
        <HopRangeResult v-if="saved.forecast?.range" :range="saved.forecast.range" />
        <p v-if="saved.forecast?.range">{{ t("hop_plan.saved_range_basis") }}</p>
        <p
          v-for="{ dose, timing: pinnedTiming, snapshot } in referenceRows"
          :key="dose.recipe_addition_index"
          class="reference-addition"
        >
          <strong>{{ dose.variety }}</strong>
          <template v-if="pinnedTiming"> · {{ pinnedTiming }}</template>
          <template v-if="dose.unsupported_amount">
            · {{ quantity(dose.unsupported_amount) }}</template
          >
          <template v-else-if="dose.grams !== undefined">
            · {{ summaryDose({ unit: "g", value: dose.grams }) }}
          </template>
          <template v-if="snapshot">
            <template v-if="snapshot.passport.facts.name !== dose.variety">
              · {{ snapshot.passport.facts.name }}
            </template>
            · {{ snapshotAA(snapshot) }} · {{ snapshotBasis(snapshot) }}
          </template>
        </p>
      </template>
    </ha-expansion-panel>
  </div>
</template>

<style scoped>
.hop-summary,
.summary-group {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.hop-summary > p,
.summary-line {
  margin: 0;
}
.summary-line,
.summary-bitterness {
  display: grid;
  gap: var(--ha-space-2, 8px);
  grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
}
.summary-line > :last-child:not(:first-child) {
  text-align: end;
}
.hop-summary small {
  display: block;
}
.summary-bitterness strong {
  display: block;
  font-size: var(--ha-font-size-xl, 20px);
}
.summary-group h4 {
  font-size: inherit;
}
</style>
