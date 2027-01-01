<script setup lang="ts">
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { ingredientAppearance } from "../recipe/ingredient-appearance";
import type { Commands } from "../../websocket/models.jsonschema";

type Range = NonNullable<Commands["brewery/batches/get"]["result"]["effective_hop_range"]>;
const props = defineProps<{
  range: Range;
  markers?: { forecast?: number; target?: number };
}>();
const { dark, i18n, language, numberFormat } = useRecipeScreenUi();
const hopColor = computed(() => ingredientAppearance("hop", dark.value).color);
const bounds = computed(() => {
  const { lower_ibu: lower, upper_ibu: upper } = props.range;
  return lower === undefined || upper === undefined ? undefined : { lower, upper };
});
const partial = computed(() => {
  const [checked, total] = props.range.coverage.split("/");
  return checked !== total || !(Number(total) > 0);
});
const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function ibu(value: number) {
  return quantities.value.hopForecast(value, false);
}
const distinct = computed(
  () => bounds.value && ibu(bounds.value.lower) !== ibu(bounds.value.upper),
);
const description = computed(() => {
  const pair = bounds.value;
  const t = i18n.value.t;
  if (!pair) return t("hop_plan.saved_range_unavailable");
  const lower = ibu(pair.lower);
  const upper = ibu(pair.upper);
  if (
    lower === upper &&
    props.markers?.forecast !== undefined &&
    lower === ibu(props.markers.forecast)
  )
    return undefined;
  return t("hop_plan.saved_range", { value: distinct.value ? `${lower}–${upper}` : lower });
});
function position(value: number | undefined) {
  const pair = bounds.value;
  if (!pair || value === undefined || value < pair.lower || value > pair.upper) return;
  if (!distinct.value) return;
  return ((value - pair.lower) / (pair.upper - pair.lower)) * 100;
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
  <div
    v-if="description || (bounds && partial) || range.reason"
    class="range-result"
    :style="{ '--hop-range-color': hopColor }"
  >
    <div v-if="description">{{ description }}</div>
    <div v-if="distinct" class="scale" aria-hidden="true">
      <span class="track"></span>
      <template v-for="mark in marks" :key="mark.kind">
        <span
          v-if="mark.position !== undefined"
          class="mark"
          :class="mark.kind"
          :style="{ insetInlineStart: `${mark.position}%` }"
        ></span>
      </template>
    </div>
    <div v-if="distinct && marks.length" class="legend">
      <span v-for="mark in marks" :key="mark.kind">
        <span class="symbol" :class="mark.kind" aria-hidden="true"></span>
        {{ i18n.t(`hop_plan.range_mark_${mark.kind}`, { value: ibu(mark.value) }) }}
        <template v-if="mark.position === undefined">
          · {{ i18n.t("hop_plan.range_mark_outside") }}
        </template>
      </span>
    </div>
    <small v-if="(bounds && partial) || range.reason">
      <template v-if="bounds && partial">{{ i18n.t("hop_plan.range_partial") }}</template>
      <template v-if="bounds && partial && range.reason"> · </template>
      <template v-if="range.reason">{{ i18n.t(`hop_plan.${range.reason}`) }}</template>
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
  /* ha-lint-disable-next-line ha-colors -- The scenario track uses the hop palette. */
  border-block-start: 2px solid var(--hop-range-color);
  opacity: 0.6;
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
.mark:dir(rtl) {
  translate: 50%;
}
.forecast {
  border-radius: 50%;
  /* ha-lint-disable-next-line ha-colors -- The forecast marker uses the hop palette. */
  background: var(--hop-range-color);
  inset-block-start: 3px;
}
.target {
  /* ha-lint-disable-next-line ha-colors -- The target marker uses the hop palette. */
  border: 2px solid var(--hop-range-color);
  inset-block-start: 12px;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
  font-size: var(--ha-font-size-s, 12px);
}
</style>
