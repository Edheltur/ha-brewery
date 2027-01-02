<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from "vue";
import { useHaComponents } from "../../shared/ha/ha-components";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { colorSwatch } from "./recipe-color";
import RecipeTargetGrid from "./recipe-target-grid.vue";
import { gravityDisplay } from "./recipe-gravity";
import IngredientTable from "./ingredient-table.vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import {
  bjcpStyleWithOriginal,
  type BreweryLocalization,
} from "../../shared/localization/localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  recipeId?: string;
  normalizedIngredients?: RecipeResult["normalized_ingredients"];
  hass?: HomeAssistant;
  bjcpStyle?: RecipeResult["bjcp_style"];
  originalStyleName?: string | undefined;
  styleRanges?: RecipeResult["style_ranges"];
  language: string;
  numberFormat?: string;
  i18n: BreweryLocalization;
  diagnosticsOwnStyleWarnings?: boolean;
  part?: "style" | "targets";
}>();
const compositionHost = useTemplateRef<HTMLElement>("compositionHost");
const mode = ref<"normalized" | "original">("normalized");
watch(
  () => props.recipeId,
  () => {
    mode.value = "normalized";
  },
);
const toggle = useHaComponents(
  () => (props.normalizedIngredients ? ["buttonToggle"] : []),
  () => props.hass,
  () => compositionHost.value,
);
const modeButtons = computed(() => [
  { value: "normalized", label: props.i18n.t("recipe.composition.normalized") ?? "" },
  { value: "original", label: props.i18n.t("recipe.composition.original") ?? "" },
]);
function changeMode(event: CustomEvent<{ value: string }>) {
  const value = event.detail.value;
  if (value === "normalized" || value === "original") mode.value = value;
}
const styleName = computed(() => {
  const style = props.bjcpStyle;
  return style
    ? bjcpStyleWithOriginal(props.i18n, style, props.originalStyleName)
    : props.recipe.style?.name;
});
const styleCode = computed(() => {
  if (props.bjcpStyle) return props.bjcpStyle.code;
  const style = props.recipe.style;
  const letter = style?.style_letter?.trim();
  if (style && /\bbjcp\b/i.test(style.style_guide) && style.category_number != null && letter) {
    return `${style.category_number}${letter.toUpperCase()}`;
  }
  return undefined;
});
const targetGroups = computed(() => {
  const recipe = props.recipe;
  const groups = [
    {
      key: "density",
      values: [
        ["original_gravity", recipe.original_gravity],
        ["final_gravity", recipe.final_gravity],
      ],
    },
    {
      key: "other",
      values: [
        ["alcohol_by_volume", recipe.alcohol_by_volume],
        ["ibu", recipe.ibu_estimate?.value],
        ["color", recipe.color_estimate],
      ],
    },
  ] as const;
  return groups
    .map(({ key, values }) => ({
      key,
      targets: values.flatMap(([field, amount]) => {
        if (!amount || !Number.isFinite(amount.value)) return [];
        const display = key === "density" ? gravityDisplay(amount) : { primary: amount };
        return [
          {
            field,
            label:
              field === "alcohol_by_volume" || field === "ibu"
                ? props.i18n.t(`recipe.targets.${field}`)
                : props.i18n.t(`recipe.fields.${field}`),
            amount,
            ...display,
            swatch: field === "color" ? colorSwatch(amount) : undefined,
            range: props.styleRanges?.find((range) => range.metric === field),
          },
        ];
      }),
    }))
    .filter(({ targets }) => targets.length);
});
const format = computed(() =>
  createQuantityFormatter(props.i18n, props.language, props.numberFormat),
);
</script>

<template>
  <p v-if="(!part || part === 'style') && styleName" class="recipe-style">
    <span>{{ styleName }}</span>
    <a
      v-if="bjcpStyle?.official_url"
      :href="bjcpStyle.official_url"
      target="_blank"
      rel="noopener noreferrer"
    >
      BJCP {{ styleCode }}
    </a>
    <span v-else-if="styleCode">BJCP {{ styleCode }}</span>
  </p>
  <h3 v-if="part === 'targets' && targetGroups.length">
    {{ i18n.t("ui.planning.recipe_targets") }}
  </h3>
  <div v-if="(!part || part === 'targets') && targetGroups.length" class="targets">
    <RecipeTargetGrid v-for="group in targetGroups" :key="group.key" :kind="group.key">
      <div v-for="target in group.targets" :key="target.field">
        <dt>{{ target.label }}</dt>
        <dd class="target-primary">
          <span>{{ format.quantity(target.primary, "recipeTarget") }}</span>
          <span
            v-if="target.swatch"
            class="swatch"
            :style="{
              /* ha-lint-disable-next-line ha-colors -- Beer color calculated from SRM. */
              backgroundColor: target.swatch,
            }"
            :title="i18n.t('recipe.targets.approximate_color')"
            aria-hidden="true"
          ></span>
        </dd>
        <dd v-if="target.secondary" class="target-secondary">
          <span>{{ format.quantity(target.secondary, "recipeTarget") }}</span>
        </dd>
        <dd
          v-if="target.range"
          class="target-secondary"
          :class="{ outside: !diagnosticsOwnStyleWarnings && target.range.outside }"
        >
          {{ format.range(target.range.min, target.range.max, target.amount.unit, "recipeTarget") }}
          <div v-if="!diagnosticsOwnStyleWarnings && target.range.outside">
            {{ i18n.t("recipe.messages.bjcp_outside_range") }}
          </div>
        </dd>
      </div>
    </RecipeTargetGrid>
  </div>
  <slot name="after-targets" />
  <div v-if="!part && normalizedIngredients" ref="compositionHost">
    <div class="composition-heading">
      <h3>{{ i18n.t("recipe.composition.title") }}</h3>
      <ha-button-toggle-group
        v-if="toggle.state.value === 'ready'"
        :buttons.prop="modeButtons"
        :active="mode"
        size="s"
        variant="neutral"
        active-variant="brand"
        role="group"
        :aria-label="`${i18n.t('recipe.composition.title')}. ${i18n.t(`recipe.composition.${mode}`)}`"
        @value-changed="changeMode"
      />
    </div>
    <p v-if="toggle.state.value === 'error'" role="status">
      {{ i18n.t("ui.states.component_unavailable") }}
    </p>
    <p class="source-volume">
      {{
        i18n.t("recipe.composition.source_volume", {
          value:
            format.quantity(recipe.batch_size, "source") ??
            i18n.t("recipe.composition.unknown") ??
            "",
        })
      }}
    </p>
    <span class="mode-status" role="status">{{ i18n.t(`recipe.composition.${mode}`) }}</span>
  </div>
  <IngredientTable
    v-if="!part"
    :recipe="recipe"
    :normalized-ingredients="normalizedIngredients"
    :show-original="mode === 'original' || toggle.state.value === 'error'"
    :language="language"
    :number-format="numberFormat"
    :i18n="i18n"
  />
</template>

<style scoped>
.composition-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
.composition-heading h3,
.source-volume {
  margin-block: 0;
}
.source-volume {
  margin-block-start: var(--ha-space-2, 8px);
  color: var(--secondary-text-color, inherit);
}
.mode-status {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.recipe-style {
  margin-block-start: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
}
.recipe-style > :last-child:not(:first-child) {
  color: var(--secondary-text-color, inherit);
}
.targets {
  margin-block: var(--ha-space-4, 16px);
}
.targets dt {
  font-weight: 500;
}
.targets dd {
  margin: 0;
}
.target-primary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 var(--ha-space-1, 4px);
}
.density .target-primary {
  font-size: max(var(--ha-font-size-l, 16px), var(--ha-font-size-m, 14px));
}
.target-primary span {
  min-width: 0;
}
.target-secondary span {
  display: inline-block;
  max-width: 100%;
}
.target-secondary {
  color: var(--secondary-text-color, inherit);
}
.outside {
  color: var(--warning-color, inherit);
}
span {
  overflow-wrap: anywhere;
}
.swatch {
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border: 1px solid var(--divider-color);
  border-radius: calc(var(--ha-border-radius-sm, 4px) / 2);
}
</style>
