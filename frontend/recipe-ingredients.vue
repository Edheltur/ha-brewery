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
const targets = computed(() => {
  const recipe = props.recipe;
  const values = [
    ["original_gravity", recipe.original_gravity],
    ["final_gravity", recipe.final_gravity],
    ["ibu", recipe.ibu_estimate?.value],
    ["color", recipe.color_estimate],
    ["alcohol_by_volume", recipe.alcohol_by_volume],
  ] as const;
  return values.flatMap(([field, amount]) =>
    amount
      ? [{ field, amount, range: props.styleRanges?.find((range) => range.metric === field) }]
      : [],
  );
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
  <h3 v-if="part === 'targets' && targets.length">{{ i18n.t("ui.planning.recipe_targets") }}</h3>
  <dl v-if="(!part || part === 'targets') && targets.length" class="targets">
    <div v-for="target in targets" :key="target.field">
      <dt>{{ i18n.t(`recipe.fields.${target.field}`) }}</dt>
      <dd>
        {{ format.quantity(target.amount, "recipeTarget") }}
      </dd>
      <dd v-if="target.range" class="range" :class="{ outside: target.range.outside }">
        {{ format.range(target.range.min, target.range.max, target.amount.unit, "recipeTarget") }}
        <div v-if="target.range.outside">{{ i18n.t("recipe.messages.bjcp_outside_range") }}</div>
      </dd>
    </div>
  </dl>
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
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: 12px;
}
.targets dt {
  font-weight: 500;
}
.targets dd {
  margin: 0;
}
.range {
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
