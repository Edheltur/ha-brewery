<script setup lang="ts">
import { computed } from "vue";
import { createNumberFormatter } from "./number-format";
import type { RecipeResult } from "./websocket/models.jsonschema";
import type { BreweryLocalization } from "./localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  styleRanges?: RecipeResult["style_ranges"];
  language: string;
  numberFormat?: string;
  i18n: BreweryLocalization;
  lists: boolean;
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
const groups = computed(() => {
  const ingredients = props.recipe.ingredients;
  return [
    { label: props.i18n.t("ui.catalog.fermentables"), items: ingredients.fermentable_additions },
    { label: props.i18n.t("ui.catalog.hops"), items: ingredients.hop_additions },
    { label: props.i18n.t("ui.catalog.cultures"), items: ingredients.culture_additions },
    { label: props.i18n.t("ui.catalog.miscellaneous"), items: ingredients.miscellaneous_additions },
    { label: props.i18n.t("ui.catalog.water"), items: ingredients.water_additions },
  ].filter((group) => group.items?.length);
});

const number = computed(() =>
  createNumberFormatter(props.language, props.numberFormat, { maximumSignificantDigits: 15 }),
);

const targetNumbers = computed(() =>
  [0, 1, 3].map((digits) =>
    createNumberFormatter(props.language, props.numberFormat, { maximumFractionDigits: digits }),
  ),
);
const targetUnits: Readonly<Record<string, string>> = {
  sg: "SG",
  plato: "°P",
  brix: "°Bx",
  IBUs: "IBU",
  Lovi: "°L",
};

function targetNumber(value: number, unit: string) {
  const index = unit === "IBUs" ? 0 : unit === "sg" ? 2 : 1;
  return targetNumbers.value[index].format(value);
}

function unitLabel(unit: string) {
  const t = props.i18n.t;
  switch (unit) {
    case "mg":
    case "g":
    case "kg":
    case "lb":
    case "oz":
      return t(`units.mass.${unit}`);
    case "1":
    case "dimensionless":
      return "";
    case "unit":
    case "each":
      return t("ui.catalog.pieces");
    case "pkg":
      return t("ui.catalog.packages");
    default:
      return props.i18n.translateDynamic(`units.volume.${unit}`);
  }
}
</script>

<template>
  <h2>{{ recipe.name }}</h2>
  <p v-if="recipe.style">{{ recipe.style.name }}</p>
  <dl v-if="targets.length" class="targets">
    <div v-for="target in targets" :key="target.field">
      <dt>{{ i18n.t(`recipe.fields.${target.field}`) }}</dt>
      <dd>
        {{ targetNumber(target.amount.value, target.amount.unit) }}
        {{ targetUnits[target.amount.unit] ?? target.amount.unit }}
      </dd>
      <dd v-if="target.range" class="range" :class="{ outside: target.range.outside }">
        {{
          i18n.t("recipe.messages.bjcp_range", {
            code: target.range.code,
            range: `${targetNumber(target.range.min, target.amount.unit)}–${targetNumber(target.range.max, target.amount.unit)} ${targetUnits[target.amount.unit] ?? target.amount.unit}`,
          })
        }}
        <div v-if="target.range.outside">{{ i18n.t("recipe.messages.bjcp_outside_range") }}</div>
      </dd>
    </div>
  </dl>
  <p v-if="!groups.length">{{ i18n.t("ui.catalog.empty") }}</p>
  <section v-for="group in groups" :key="group.label">
    <h3>{{ group.label }}</h3>
    <component :is="lists ? 'ha-list-base' : 'ul'">
      <component
        :is="lists ? 'ha-list-item-base' : 'li'"
        v-for="(item, index) in group.items"
        :key="index"
      >
        <span :slot.attr="'headline'">{{ item.name }}</span>
        <span v-if="item.amount" :slot.attr="'end'"
          >{{ number.format(item.amount.value) }} {{ unitLabel(item.amount.unit) }}</span
        >
      </component>
    </component>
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
li {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
ul {
  padding: 0;
}
span {
  overflow-wrap: anywhere;
}
[slot="end"] {
  text-align: end;
}
</style>
