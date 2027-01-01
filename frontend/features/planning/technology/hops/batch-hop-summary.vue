<script setup lang="ts">
import { computed } from "vue";
import HopRangeResult from "../../hop-range-result.vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { distinguishHopAlpha } from "../../../../shared/formatting/hop-alpha-format";
import { groupHopNeighbors } from "./hop-neighbors";
import { massInGrams } from "../../../../shared/formatting/quantity-format";
import { hopAgingReason, samePassportValue } from "../../../hops/hop-passport";
import type { Commands } from "../../../../websocket/models.jsonschema";
import { useHopPlanFormat } from "./use-hop-plan-format";

type Batch = Commands["brewery/batches/get"]["result"];
type PackageSnapshot =
  Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"]["packages"][string];
const props = defineProps<{ batch: Batch }>();
const { i18n } = useRecipeScreenUi();
const { t, quantities, summaryDose, passportBasis, ibuText, timing } = useHopPlanFormat();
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
const knownIssues = computed(() => {
  const reason = activePlan.value?.unavailable_reason;
  return reason && reason !== "manual_plan"
    ? i18n.value.translateOptional(`hop_plan.${reason}`)
    : undefined;
});
const activeAdditions = computed(
  () => new Map(activePlan.value?.additions.map((dose) => [dose.recipe_addition_index, dose])),
);

function selection(name: string, id?: string) {
  const snapshot = id ? saved.value?.packages[id] : undefined;
  return id && snapshot ? { name, id, snapshot } : undefined;
}

const summaryGroups = computed(() => {
  const brew = props.batch.batch.brew;
  const originals = "recipe" in brew ? brew.recipe.beerjson.ingredients.hop_additions : undefined;
  return groupHopNeighbors(summary.value, (hop) => hop.timing ?? {}).map(
    ({ stage: { use, step }, entries }) => {
      const total = entries.reduce<number | undefined>((sum, { row }) => {
        const grams = row.amount && massInGrams(row.amount);
        return sum === undefined || grams === undefined ? undefined : sum + grams;
      }, 0);
      return {
        index: entries[0]!.index,
        use,
        step,
        total,
        rows: entries.map(({ row: hop, index }) => ({
          index,
          hop,
          original: originals?.[index] ?? props.batch.hop_editor_rows?.[index]?.original,
          selection: selection(hop.name, activeAdditions.value.get(index)?.package_id),
        })),
      };
    },
  );
});

const activeSnapshots = computed(() =>
  summaryGroups.value.flatMap(({ rows }) =>
    rows.flatMap(({ index, hop, selection }) => (selection ? [{ index, hop, selection }] : [])),
  ),
);
type Selection = NonNullable<ReturnType<typeof selection>>;
const displayAlpha = computed(() =>
  distinguishHopAlpha(
    quantities.value,
    activeSnapshots.value.map(({ selection: { name, snapshot } }) => [
      name,
      snapshot.passport.facts.declared_aa_pct,
    ]),
  ),
);

const packageLabels = computed(() => {
  const groups = new Map<string, Map<string, Selection>>();
  function add(pack: Selection, at: string) {
    const key = JSON.stringify([pack.name, at, snapshotAA(pack)]);
    const group = groups.get(key) ?? new Map();
    group.set(pack.id, pack);
    groups.set(key, group);
  }
  for (const { hop, selection } of activeSnapshots.value) add(selection, timing(hop));
  const labels = new Map<string, string>();
  const numbering = new Set<string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const descriptions = [...group.values()].map(
      ({ id, snapshot }) => [id, passportBasis(snapshot.passport)] as const,
    );
    for (const [id, label] of descriptions) {
      if (!label || descriptions.filter(([, other]) => other === label).length > 1)
        numbering.add(id);
      else labels.set(id, label);
    }
  }
  [...numbering].sort().forEach((id, index) => labels.set(id, `№${index + 1}`));
  return labels;
});

type Hop = (typeof summary.value)[number];

function changedDose(hop: Hop, original: Hop) {
  const grams = hop.amount && massInGrams(hop.amount);
  const originalGrams = original.amount && massInGrams(original.amount);
  if (grams !== undefined && originalGrams !== undefined) return grams !== originalGrams;
  return !samePassportValue(hop.amount, original.amount);
}

function snapshotAA({ name, snapshot }: Selection) {
  const label = snapshot.passport.facts.declared_aa_pct;
  if (label === undefined) return t("hop_passport.unknown_aa");
  const remaining = snapshot.aging?.remaining_aa;
  const aa = displayAlpha.value(name, label);
  const residual =
    remaining == null
      ? ""
      : ` → ${quantities.value.number(remaining * 100, "%", "hopRemainingAlpha")}`;
  return `AA ${aa}${residual}%`;
}

function packageLabel(pack: Selection) {
  return [snapshotAA(pack), packageLabels.value.get(pack.id)].filter(Boolean).join(" · ");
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
      v-if="batch.effective_hop_range"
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
          <small v-if="row.selection">{{ packageLabel(row.selection) }}</small>
          <small v-if="row.selection && snapshotIssue(row.selection.snapshot)">
            {{ snapshotIssue(row.selection.snapshot) }}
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
  </div>
</template>

<style scoped>
.hop-summary,
.summary-group {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.hop-summary {
  overflow-wrap: anywhere;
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
.summary-bitterness {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.summary-bitterness > :nth-child(2),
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
