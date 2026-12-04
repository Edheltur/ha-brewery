<script setup lang="ts">
import { computed } from "vue";
import { recipeTargets } from "./recipe-targets";
import { createNumberFormatter } from "./number-format";
import type { RecipeResult } from "./websocket/models.jsonschema";
import type { useI18n } from "./localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  language: string;
  numberFormat?: string;
  i18n: ReturnType<typeof useI18n>;
  lists: boolean;
}>();
const targets = computed(() => recipeTargets(props.recipe));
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

const boundary = computed(() =>
  createNumberFormatter(props.language, props.numberFormat, { maximumFractionDigits: 3 }),
);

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
      <dd>{{ number.format(target.value) }} {{ target.unit }}</dd>
      <dd v-if="target.range" class="range" :class="{ outside: target.range.outside }">
        {{
          i18n.t("recipe.messages.bjcp_range", {
            code: target.range.code,
            range: `${boundary.format(target.range.min)}–${boundary.format(target.range.max)} ${target.unit}`,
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
