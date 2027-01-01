<script setup lang="ts">
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { decimalFormatter } from "../../shared/forms/form-values";
import type { Commands } from "../../websocket/models.jsonschema";

type Range = NonNullable<Commands["brewery/batches/get"]["result"]["effective_hop_range"]>;
const props = defineProps<{
  range: Range;
  markers?: { forecast: number; target?: number };
  trackOnly?: boolean;
}>();
const { hass, i18n, language, numberFormat } = useRecipeScreenUi();
const format = computed(() =>
  decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format),
);
const bounds = computed(() => {
  const { lower_ibu: lower, upper_ibu: upper } = props.range;
  return lower === undefined || upper === undefined ? undefined : { lower, upper };
});
const coverage = computed(() => {
  const [checked, total] = props.range.coverage.split("/");
  return { checked, total, partial: checked !== total };
});
const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function ibu(value: number) {
  return quantities.value.hopForecast(value, false);
}
const description = computed(() => {
  const pair = bounds.value;
  const t = i18n.value.t;
  if (!pair) return t("hop_plan.saved_range_unavailable");
  const lower = ibu(pair.lower);
  const upper = ibu(pair.upper);
  return t("hop_plan.saved_range", { value: lower === upper ? lower : `${lower}–${upper}` });
});
function position(value: number | undefined) {
  const pair = bounds.value;
  if (!pair || value === undefined || value < pair.lower || value > pair.upper) return;
  return pair.lower === pair.upper ? 50 : ((value - pair.lower) / (pair.upper - pair.lower)) * 100;
}
const marks = computed(() =>
  props.markers
    ? (["forecast", "target"] as const).flatMap((kind) => {
        const value = props.markers?.[kind];
        return value === undefined ? [] : [{ kind, value, position: position(value) }];
      })
    : [],
);
</script>

<template>
  <div class="range-result">
    <div v-if="!trackOnly">{{ description }}</div>
    <div v-if="bounds && markers" class="scale" aria-hidden="true">
      <span class="track" :class="{ point: bounds.lower === bounds.upper }"></span>
      <template v-for="mark in marks" :key="mark.kind">
        <span
          v-if="mark.position !== undefined"
          class="mark"
          :class="mark.kind"
          :style="{ insetInlineStart: `${mark.position}%` }"
        ></span>
      </template>
    </div>
    <div v-if="bounds && markers && !trackOnly" class="legend">
      <span v-for="mark in marks" :key="mark.kind">
        <span class="symbol" :class="mark.kind" aria-hidden="true"></span>
        {{ i18n.t(`hop_plan.range_mark_${mark.kind}`, { value: ibu(mark.value) }) }}
        <template v-if="mark.position === undefined">
          · {{ i18n.t("hop_plan.range_mark_outside") }}
        </template>
      </span>
    </div>
    <small v-if="!trackOnly">
      {{
        coverage.total === "?"
          ? i18n.t("hop_plan.coverage_unknown", { checked: format(Number(coverage.checked)) })
          : i18n.t("hop_plan.coverage_known", {
              checked: format(Number(coverage.checked)),
              total: format(Number(coverage.total)),
            })
      }}
      <template v-if="coverage.partial"> · {{ i18n.t("hop_plan.range_partial") }}</template>
      <template v-if="range.reason"> · {{ i18n.t(`hop_plan.${range.reason}`) }}</template>
    </small>
  </div>
</template>

<style scoped>
.range-result {
  min-inline-size: 0;
  overflow-wrap: anywhere;
}
.scale {
  position: relative;
  block-size: 22px;
  margin-inline: var(--ha-space-2, 8px);
}
.track {
  position: absolute;
  inset-inline: 0;
  inset-block-start: 10px;
  border-block-start: 2px solid var(--divider-color);
}
.track.point {
  inset-inline: 50% auto;
  inline-size: 0;
  block-size: 6px;
  inset-block-start: 8px;
  border-inline-start: 2px solid var(--divider-color);
}
.mark,
.symbol {
  display: inline-block;
  box-sizing: border-box;
  inline-size: 8px;
  block-size: 8px;
}
.mark {
  position: absolute;
  translate: -50%;
}
.forecast {
  border-radius: 50%;
  background: var(--primary-color);
  inset-block-start: 3px;
}
.target {
  border: 2px solid var(--primary-color);
  inset-block-start: 12px;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
  font-size: var(--ha-font-size-s, 12px);
}
</style>
