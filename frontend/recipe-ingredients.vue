<script setup lang="ts">
import { computed } from "vue";
import { createQuantityFormatter } from "./quantity-format";
import type { RecipeResult } from "./websocket/models.jsonschema";
import type { BreweryLocalization } from "./localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  styleRanges?: RecipeResult["style_ranges"];
  language: string;
  numberFormat?: string;
  i18n: BreweryLocalization;
}>();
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
const groups = computed(() =>
  ingredientGroups
    .map(([key, field, context]) => ({
      key,
      field,
      context,
      items: props.recipe.ingredients[field],
    }))
    .filter((group) => group.items?.length),
);

const format = computed(() =>
  createQuantityFormatter(props.i18n, props.language, props.numberFormat),
);
</script>

<template>
  <h2>{{ recipe.name }}</h2>
  <p v-if="recipe.style">{{ recipe.style.name }}</p>
  <dl v-if="targets.length" class="targets">
    <div v-for="target in targets" :key="target.field">
      <dt>{{ i18n.t(`recipe.fields.${target.field}`) }}</dt>
      <dd>
        {{ format.quantity(target.amount, "recipeTarget") }}
      </dd>
      <dd v-if="target.range" class="range" :class="{ outside: target.range.outside }">
        {{
          i18n.t("recipe.messages.bjcp_range", {
            code: target.range.code,
            range: format.range(
              target.range.min,
              target.range.max,
              target.amount.unit,
              "recipeTarget",
            ),
          })
        }}
        <div v-if="target.range.outside">{{ i18n.t("recipe.messages.bjcp_outside_range") }}</div>
      </dd>
    </div>
  </dl>
  <p v-if="!groups.length">{{ i18n.t("ui.catalog.empty") }}</p>
  <section v-for="group in groups" :key="group.key">
    <h3>{{ i18n.t(group.key) }}</h3>
    <ha-list-base>
      <ha-list-item-base v-for="(item, index) in group.items" :key="index">
        <span slot="headline">{{ item.name }}</span>
        <span v-if="item.amount" slot="end">{{
          format.quantity(
            item.amount,
            group.field === "miscellaneous_additions" &&
              "type" in item &&
              item.type === "water agent"
              ? "source"
              : group.context,
          )
        }}</span>
      </ha-list-item-base>
    </ha-list-base>
  </section>
</template>

<style scoped>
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
