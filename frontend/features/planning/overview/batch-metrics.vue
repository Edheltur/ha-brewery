<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from "vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import {
  createQuantityFormatter,
  quantityUnitLabel,
} from "../../../shared/formatting/quantity-format";
import { useHaComponents } from "../../../shared/ha/ha-components";
import type { RecipeResult } from "../../../websocket/models.jsonschema";
import { hasFermentation, type FermentationData } from "../../fermentation/fermentation-data";
import type { FermentationAnchor } from "../../fermentation/fermentation-portions";
import { colorSwatch } from "../../recipe/recipe-color";
import RecipeTargetGrid from "../../recipe/recipe-target-grid.vue";
import { gravityDisplay } from "../../recipe/recipe-gravity";
import { portionMetrics } from "./portion-metrics";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  portions: readonly FermentationAnchor[];
  fermentationData: FermentationData;
  forecast?: number;
  stale: boolean;
}>();
const { hass, i18n, language, numberFormat } = useRecipeScreenUi();
const host = useTemplateRef<HTMLElement>("host");
const toggle = useHaComponents(
  () => (props.portions.length ? ["buttonToggle"] : []),
  () => hass.value,
  () => host.value,
);
const recipeKey = "recipe";
const portionKey = (id: string) => `portion:${id}`;
const selected = ref<string>();
watch(
  () => props.portions,
  (portions) => {
    if (selected.value === undefined) {
      const first = portions.find(hasFermentation);
      if (portions.length) selected.value = first ? portionKey(first.id) : recipeKey;
    } else if (
      selected.value !== recipeKey &&
      !portions.some(({ id }) => portionKey(id) === selected.value)
    ) {
      selected.value = recipeKey;
    }
  },
  { immediate: true },
);
const current = computed(() => selected.value ?? recipeKey);
const title = computed(() => i18n.value.t("ui.planning.metrics.title"));
const buttons = computed(() => {
  const names = props.portions.map(
    ({ name }, index) =>
      name?.trim() || `${i18n.value.t("brew.journal.types.transfer.title")} ${index + 1}`,
  );
  const recipe = i18n.value.t("ui.planning.metrics.recipe") ?? "";
  const reserved = new Set([recipe, ...names]);
  const used = new Set([recipe]);
  return [
    { value: recipeKey, label: recipe },
    ...props.portions.map(({ id }, index) => {
      const name = names[index] ?? "";
      let label = name;
      if (name === recipe || names.indexOf(name) !== names.lastIndexOf(name)) {
        let suffix = index + 1;
        do {
          label = `${name} (${suffix++})`;
        } while (reserved.has(label) || used.has(label));
      }
      used.add(label);
      return { value: portionKey(id), label };
    }),
  ];
});
const selectedLabel = computed(
  () => buttons.value.find(({ value }) => value === current.value)?.label,
);
function select(event: CustomEvent<{ value: string }>) {
  if (buttons.value.some(({ value }) => value === event.detail.value)) {
    selected.value = event.detail.value;
  }
}

const quantity = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
type Amount = { value: number; unit: string };
function metric(amount?: Amount | null, density = false, forecast = false) {
  if (!amount || !Number.isFinite(amount.value)) return { number: "—" };
  const display = density ? gravityDisplay(amount) : { primary: amount };
  const { value, unit } = display.primary;
  return {
    number: quantity.value.number(value, unit, forecast ? "hopForecast" : "recipeTarget"),
    unit: quantityUnitLabel(i18n.value, unit),
    secondary: quantity.value.quantity(display.secondary, "recipeTarget"),
  };
}
type Metric = ReturnType<typeof metric> & { label?: string; source?: string; swatch?: string };
type Mode = { key: string; status?: string; density: Metric[]; other: Metric[] };

const modes = computed<Mode[]>(() => {
  const recipe = props.recipe;
  const now = Date.now() / 1000;
  return [undefined, ...props.portions].map((portion) => {
    const data = props.fermentationData;
    const readings = portion && portionMetrics(data, portion, now);
    const status = readings?.status;
    const forecast =
      (!props.portions.length || !!portion) && !props.stale ? props.forecast : undefined;
    const ibu =
      forecast === undefined ? recipe.ibu_estimate?.value : { value: forecast, unit: "IBUs" };
    return {
      key: portion ? portionKey(portion.id) : recipeKey,
      status:
        props.stale && portion
          ? i18n.value.t("ui.planning.metrics.stale")
          : status === "active" || status === "ended" || !status
            ? i18n.value.t(`ui.planning.metrics.${status ?? "planned"}`)
            : i18n.value.t(`brew.fermentation.${status}`),
      density: [
        {
          label: i18n.value.t("recipe.fields.original_gravity"),
          ...metric(portion ? readings?.og : recipe.original_gravity, true),
        },
        {
          label:
            status === "active"
              ? i18n.value.t("ui.planning.metrics.current_gravity")
              : i18n.value.t("recipe.fields.final_gravity"),
          ...metric(portion ? readings?.gravity : recipe.final_gravity, true),
        },
      ],
      other: [
        {
          label: i18n.value.t("recipe.targets.alcohol_by_volume"),
          ...metric(portion ? readings?.abv : recipe.alcohol_by_volume),
        },
        {
          label: i18n.value.t("recipe.targets.ibu"),
          ...metric(ibu, false, forecast !== undefined),
          source:
            ibu &&
            i18n.value.t(
              forecast === undefined
                ? "ui.planning.metrics.recipe"
                : "ui.planning.metrics.forecast",
            ),
        },
        {
          label: i18n.value.t("recipe.fields.color"),
          ...metric(recipe.color_estimate),
          swatch: recipe.color_estimate && colorSwatch(recipe.color_estimate),
        },
      ],
    };
  });
});
</script>

<template>
  <section ref="host" class="batch-metrics" aria-labelledby="batch-metrics-title">
    <h3 id="batch-metrics-title">{{ title }}</h3>
    <div v-if="portions.length" class="metrics-selector">
      <ha-button-toggle-group
        v-if="toggle.state.value === 'ready'"
        :buttons.prop="buttons"
        :active="current"
        size="s"
        variant="neutral"
        active-variant="brand"
        role="group"
        :aria-label="`${title}. ${selectedLabel}`"
        @value-changed="select"
      />
      <p v-else-if="toggle.state.value === 'error'" role="status">
        {{ i18n.t("ui.states.component_unavailable") }}
      </p>
    </div>
    <p class="metrics-status variants">
      <span v-for="mode in modes" :key="mode.key" :class="{ reserved: mode.key !== current }">{{
        mode.status
      }}</span>
    </p>
    <RecipeTargetGrid v-for="group in ['density', 'other'] as const" :key="group" :kind="group">
      <div v-for="(_, index) in modes[0]?.[group]" :key="index" class="metric-cell">
        <dt class="variants">
          <span v-for="mode in modes" :key="mode.key" :class="{ reserved: mode.key !== current }">
            {{ mode[group][index]?.label }}
          </span>
        </dt>
        <dd class="variants">
          <div
            v-for="mode in modes"
            :key="mode.key"
            class="metric-value"
            :class="{ reserved: mode.key !== current }"
          >
            <span
              >{{ mode[group][index]?.number }} <small>{{ mode[group][index]?.unit }}</small></span
            >
            <span
              v-if="group === 'other' && mode.other[index]?.swatch"
              class="swatch"
              :style="{
                /* ha-lint-disable-next-line ha-colors -- Beer color calculated from SRM. */
                backgroundColor: mode.other[index]?.swatch,
              }"
              :title="i18n.t('recipe.targets.approximate_color')"
              aria-hidden="true"
            />
          </div>
        </dd>
        <dd
          v-if="group === 'density' || modes.some((mode) => mode.other[index]?.source)"
          class="variants metric-secondary"
        >
          <span v-for="mode in modes" :key="mode.key" :class="{ reserved: mode.key !== current }">
            {{ group === "density" ? mode.density[index]?.secondary : mode.other[index]?.source }}
          </span>
        </dd>
      </div>
    </RecipeTargetGrid>
  </section>
</template>

<style scoped>
.batch-metrics {
  margin-block: var(--ha-space-4, 16px);
  overflow-wrap: anywhere;
}
.metrics-selector {
  overflow-x: auto;
}
.metrics-selector ha-button-toggle-group {
  display: inline-block;
  inline-size: max-content;
  white-space: nowrap;
}
.metrics-status,
.metric-secondary,
.metric-value small {
  color: var(--secondary-text-color);
}
.variants {
  display: grid;
}
.variants > * {
  grid-area: 1 / 1;
  min-inline-size: 0;
}
.reserved {
  visibility: hidden;
}
.metric-cell {
  display: grid;
  grid-template-rows: subgrid;
  grid-row: span 3;
  row-gap: 0;
}
dt {
  font-weight: 500;
}
dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.metric-value {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--ha-space-1, 4px);
}
.density .metric-value {
  font-size: max(var(--ha-font-size-l, 16px), var(--ha-font-size-m, 14px));
}
.swatch {
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border: 1px solid var(--divider-color);
  border-radius: calc(var(--ha-border-radius-sm, 4px) / 2);
}
</style>
