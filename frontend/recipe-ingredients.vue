<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "./quantity-format";
import type { RecipeResult } from "./websocket/models.jsonschema";
import { bjcpStyleWithOriginal, type BreweryLocalization } from "./localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  bjcpStyle?: RecipeResult["bjcp_style"];
  styleRanges?: RecipeResult["style_ranges"];
  language: string;
  numberFormat?: string;
  i18n: BreweryLocalization;
  part?: "style" | "targets" | "ingredients";
  compact?: boolean;
}>();
const styleName = computed(() => {
  const style = props.bjcpStyle;
  return style ? bjcpStyleWithOriginal(props.i18n, style) : props.recipe.style?.name;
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
type Amount = { value: number; unit: string };

// Match extract_from_sg and gravity_sg in brewery/domain/density.py.
// Reverse the same unrounded polynomial for recipe extract without a wort correction factor.
function extractFromSg(sg: number) {
  return ((135.997 * sg - 630.272) * sg + 1111.14) * sg - 616.868;
}

function gravityDisplay(amount: Amount): { primary: Amount; secondary?: Amount } {
  const { value, unit } = amount;
  if (unit === "sg" && value > 0) {
    const plato = value === 1 ? 0 : extractFromSg(value);
    if (Number.isFinite(plato)) {
      return { primary: { value: plato, unit: "plato" }, secondary: amount };
    }
  }
  if ((unit === "plato" || unit === "brix") && value >= 0 && value <= extractFromSg(1.5)) {
    let low = 1;
    let high = 1.5;
    for (let iteration = 0; value !== 0 && iteration < 52; iteration++) {
      const middle = (low + high) / 2;
      if (extractFromSg(middle) < value) low = middle;
      else high = middle;
    }
    return {
      primary: { value, unit: "plato" },
      secondary: { value: value === 0 ? 1 : (low + high) / 2, unit: "sg" },
    };
  }
  return { primary: amount };
}

function colorSwatch({ value, unit }: Amount) {
  if (value < 0 || (unit !== "SRM" && unit !== "EBC")) return undefined;
  // Same EBC/SRM ratio as BJCP recipe ranges. Grain Lovibond has no wort swatch.
  const srm = unit === "EBC" ? value / 1.97 : value;
  // Illustrative sRGB attenuation. Blue and green fade faster than red as SRM rises.
  const channels = [0.975, 0.88, 0.7].map((factor) => Math.round(255 * factor ** srm));
  return `rgb(${channels.join(" ")})`;
}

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
const ingredientGroups = [
  ["ui.catalog.fermentables", "fermentable_additions", "fermentable"],
  ["ui.catalog.hops", "hop_additions", "ingredientDose"],
  ["ui.catalog.cultures", "culture_additions", "ingredientDose"],
  ["ui.catalog.miscellaneous", "miscellaneous_additions", "ingredientDose"],
  ["ui.catalog.water", "water_additions", "waterPlan"],
] as const;
const authorWaterTreatment = computed(() =>
  props.recipe.ingredients.miscellaneous_additions?.filter((item) => item.type === "water agent"),
);
const groups = computed(() =>
  ingredientGroups
    .map(([key, field, context]) => ({
      key,
      field,
      context,
      items:
        field === "miscellaneous_additions"
          ? props.recipe.ingredients[field]?.filter((item) => item.type !== "water agent")
          : props.recipe.ingredients[field],
    }))
    .filter((group) => group.items?.length),
);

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
    <dl v-for="group in targetGroups" :key="group.key" class="target-group" :class="group.key">
      <div v-for="target in group.targets" :key="target.field">
        <dt>{{ target.label }}</dt>
        <dd class="target-primary">
          <span>{{ format.quantity(target.primary, "recipeTarget") }}</span>
          <span
            v-if="target.swatch"
            class="swatch"
            :style="{ backgroundColor: target.swatch }"
            :title="i18n.t('recipe.targets.approximate_color')"
            aria-hidden="true"
          ></span>
        </dd>
        <dd v-if="target.secondary" class="target-secondary">
          <span>{{ format.quantity(target.secondary, "recipeTarget") }}</span>
        </dd>
        <dd v-if="target.range" class="target-secondary" :class="{ outside: target.range.outside }">
          {{ format.range(target.range.min, target.range.max, target.amount.unit, "recipeTarget") }}
          <div v-if="target.range.outside">{{ i18n.t("recipe.messages.bjcp_outside_range") }}</div>
        </dd>
      </div>
    </dl>
  </div>
  <template v-if="!part || part === 'ingredients'">
    <p v-if="!groups.length && !authorWaterTreatment?.length">{{ i18n.t("ui.catalog.empty") }}</p>
    <section v-for="group in groups" :key="group.key">
      <h3>{{ i18n.t(group.key) }}</h3>
      <ul v-if="compact" class="ingredient-rows">
        <li v-for="(item, index) in group.items" :key="index">
          <span>{{ item.name }}</span>
          <span v-if="item.amount">{{ format.quantity(item.amount, group.context) }}</span>
        </li>
      </ul>
      <ha-list-base v-else>
        <ha-list-item-base v-for="(item, index) in group.items" :key="index">
          <span slot="headline">{{ item.name }}</span>
          <span v-if="item.amount" slot="end">{{
            format.quantity(item.amount, group.context)
          }}</span>
        </ha-list-item-base>
      </ha-list-base>
    </section>
    <section v-if="authorWaterTreatment?.length" class="author-water-treatment">
      <h3>{{ i18n.t("recipe.author_water_treatment.title") }}</h3>
      <p>{{ i18n.t("recipe.author_water_treatment.reference_only") }}</p>
      <ul v-if="compact" class="ingredient-rows">
        <li v-for="(item, index) in authorWaterTreatment" :key="index">
          <span>{{ item.name }}</span>
          <span>{{ format.quantity(item.amount, "source") }}</span>
        </li>
      </ul>
      <ha-list-base v-else>
        <ha-list-item-base v-for="(item, index) in authorWaterTreatment" :key="index">
          <span slot="headline">{{ item.name }}</span>
          <span slot="end">{{ format.quantity(item.amount, "source") }}</span>
        </ha-list-item-base>
      </ha-list-base>
    </section>
  </template>
</template>

<style scoped>
.ingredient-rows {
  display: grid;
  grid-template-columns: minmax(0, 1fr) fit-content(45%);
  padding: 0;
  row-gap: 0.25em;
}
.ingredient-rows li {
  list-style: none;
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  column-gap: 0.65em;
}
.ingredient-rows li > :nth-child(2) {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.recipe-style {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.recipe-style > :last-child:not(:first-child) {
  color: var(--secondary-text-color, inherit);
}
.targets {
  margin-block: 1em;
}
.target-group {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(var(--target-width), 100%), 1fr));
  gap: 0.65em;
  margin: 0;
  overflow-wrap: anywhere;
}
.density {
  --target-width: 8em;
}
.other {
  --target-width: 5.5em;
}
.target-group + .target-group {
  border-block-start: 1px solid var(--divider-color, currentColor);
  margin-block-start: 0.65em;
  padding-block-start: 0.65em;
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
  gap: 0 0.35em;
}
.density .target-primary {
  font-size: 1.15em;
}
.target-primary span {
  min-width: 0;
}
.swatch {
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border: 1px solid var(--secondary-text-color, #767676);
  border-radius: 2px;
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
[slot="end"] {
  text-align: end;
}
</style>
