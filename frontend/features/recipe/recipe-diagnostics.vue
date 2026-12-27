<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import ContextMessage from "../../shared/components/context-message.vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import type { BreweryLocalization } from "../../shared/localization/localization";
import type { RecipeResult } from "../../websocket/models.jsonschema";

type Diagnostic = NonNullable<RecipeResult["diagnostics"]>[number];
const props = defineProps<{
  diagnostics?: RecipeResult["diagnostics"];
  i18n: BreweryLocalization;
  language: string;
  numberFormat?: string;
}>();
const emit = defineEmits<{ focusedPanelRemoved: [] }>();
const panel = useTemplateRef<HTMLElement>("panel");
const severityOrder = { error: 0, warning: 1, info: 2 };
const icons = {
  error: "mdi:alert-circle-outline",
  warning: "mdi:alert-outline",
  info: "mdi:information-outline",
};
const groups = computed(() =>
  (props.diagnostics ?? []).toSorted(
    (a, b) => severityOrder[a.severity] - severityOrder[b.severity],
  ),
);
const summaryOrder: Diagnostic["code"][] = [
  "unsupported_mash",
  "invalid_grain",
  "manual_operation",
  "manual_timing",
  "grain_volume",
  "water_volumes",
  "recipe_type",
  "bjcp",
];
function summaryKey(group: Diagnostic) {
  if (group.code === "batch_size" && group.planned_volume_unavailable === false) {
    return "per_liter_unavailable";
  }
  if (group.code === "unsupported_mash" && group.actions?.includes("start")) {
    return "invalid_grain";
  }
  if (group.code !== "water_volumes") return group.code;
  return group.missing_volumes?.length ? "water_volumes" : "scaling_unavailable";
}
const summary = computed(() => {
  const first =
    summaryOrder
      .map((code) =>
        groups.value.find(
          (group) =>
            group.code === code && (code !== "water_volumes" || group.missing_volumes?.length),
        ),
      )
      .find((group) => group !== undefined) ?? groups.value[0];
  if (!first) return "";
  const blocked = groups.value.flatMap((group) => group.actions ?? []);
  const title =
    (blocked.includes("plan") && blocked.includes("start")
      ? props.i18n.t("recipe.diagnostics.plan_and_start")
      : props.i18n.t(`recipe.diagnostics.${summaryKey(first)}`)) ?? "";
  const more =
    groups.value.length - (blocked.includes("plan") && blocked.includes("start") ? 2 : 1);
  return more > 0 ? props.i18n.t("recipe.diagnostics.more", { title, count: more }) : title;
});
const format = computed(() =>
  createQuantityFormatter(props.i18n, props.language, props.numberFormat),
);

function displayRange(range: NonNullable<Diagnostic["ranges"]>[number]) {
  const formatter = format.value;
  const target = formatter.number(range.value, range.unit, "recipeTarget");
  const bound = range.value < range.min ? range.min : range.max;
  const context =
    target === formatter.number(bound, range.unit, "recipeTarget") ? "source" : "recipeTarget";
  return {
    value: formatter.quantity(range, context),
    interval: formatter.range(range.min, range.max, range.unit, context),
  };
}

watch(
  () => groups.value.length > 0,
  (visible) => {
    const section = panel.value;
    if (
      !visible &&
      section &&
      section.contains((section.getRootNode() as ShadowRoot | Document).activeElement)
    )
      emit("focusedPanelRemoved");
  },
  { flush: "pre" },
);
</script>

<template>
  <section v-if="groups.length" ref="panel" class="recipe-diagnostics">
    <ha-expansion-panel
      :header="i18n.t('recipe.diagnostics.title') ?? ''"
      :secondary="summary ?? ''"
    >
      <ha-icon
        slot="leading-icon"
        :icon="icons[groups[0]!.severity]"
        :class="groups[0]!.severity"
        aria-hidden="true"
      />
      <ul class="diagnostic-list">
        <li
          v-for="group in groups"
          :key="
            group.code +
            ':' +
            (group.positions ?? []).map(({ array, index }) => array + ':' + index).join(',')
          "
        >
          <ContextMessage :severity="group.severity" :code="group.code" inline quiet>
            <strong>{{ i18n.t(`recipe.diagnostics.${summaryKey(group)}`) }}</strong>
            <span class="diagnostic-line" v-if="group.recipe_type">
              {{
                i18n.t("recipe.diagnostics.recipe_type_detail", {
                  type: i18n.t(`recipe.diagnostics.type_${group.recipe_type}`) ?? group.recipe_type,
                })
              }}
            </span>
            <span
              class="diagnostic-line"
              v-else-if="
                group.code !== 'bjcp' &&
                group.code !== 'water_volumes' &&
                group.code !== 'recipe_type' &&
                (group.code !== 'batch_size' || group.planned_volume_unavailable !== false)
              "
            >
              {{
                group.phase_reason === "incompatible_phase"
                  ? i18n.t("brew.preparation.manual_incompatible_phase")
                  : group.phase_reason === "undefined_phase"
                    ? i18n.t("brew.preparation.manual_unknown_phase")
                    : i18n.t(`recipe.diagnostics.detail_${group.code}`)
              }}
            </span>
            <span v-if="group.mash_type" class="diagnostic-line">
              {{
                i18n.translateOptional(`recipe.diagnostics.mash_type_${group.mash_type}`) ??
                group.mash_type
              }}
            </span>
            <span class="diagnostic-line" v-if="group.missing_volumes?.length">
              {{
                group.missing_volumes
                  .map((v) => i18n.t(`batch.fields.${v}_water_volume`))
                  .join(", ")
              }}
            </span>
            <span class="diagnostic-line" v-if="group.scaling_unavailable">
              {{ i18n.t("recipe.diagnostics.detail_scaling_unavailable") }}
            </span>
            <span
              class="diagnostic-line"
              v-for="position in group.positions"
              :key="`${position.array}:${position.index}`"
            >
              {{ position.name }} · {{ format.quantity(position.amount, "source") }}
            </span>

            <span class="diagnostic-line" v-if="group.grain_shares_unavailable">
              {{ i18n.t("recipe.diagnostics.detail_grain_total") }}
            </span>
            <span class="diagnostic-line" v-if="group.per_liter_unavailable">
              {{ i18n.t("recipe.diagnostics.detail_per_liter") }}
            </span>
            <span class="diagnostic-line" v-if="group.dose_scaling_limited">
              {{ i18n.t("recipe.diagnostics.ingredient_scaling") }}
            </span>
            <span class="diagnostic-line" v-if="group.manual_addition">
              {{ i18n.t(`recipe.diagnostics.detail_${group.manual_addition}`) }}
            </span>
            <span
              class="diagnostic-line"
              v-if="group.code === 'manual_operation' && group.extract_points?.length"
            >
              {{ i18n.t("recipe.diagnostics.detail_volume_extract") }}
            </span>
            <span class="diagnostic-line" v-if="group.extract_points?.length">
              {{
                i18n.t("recipe.diagnostics.affected_efficiency", {
                  points: group.extract_points
                    .map((point) => i18n.t(`recipe.diagnostics.point_${point}`))
                    .join(", "),
                })
              }}
            </span>
            <span class="diagnostic-line" v-for="range in group.ranges" :key="range.metric">
              {{
                range.metric === "ibu" || range.metric === "alcohol_by_volume"
                  ? i18n.t(`recipe.targets.${range.metric}`)
                  : i18n.t(`recipe.fields.${range.metric}`)
              }}
              {{ displayRange(range).value }}
              ({{ displayRange(range).interval }})
            </span>
          </ContextMessage>
        </li>
      </ul>
    </ha-expansion-panel>
  </section>
</template>

<style scoped>
.recipe-diagnostics {
  margin-block: var(--ha-space-4, 16px);
  overflow-wrap: anywhere;
}
.diagnostic-line {
  display: block;
}
.diagnostic-list {
  list-style: none;
  padding: 0;
  margin: var(--ha-space-2, 8px);
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.error {
  color: var(--error-color);
}
.warning {
  color: var(--warning-color);
}
.info {
  color: var(--secondary-text-color);
}
</style>
