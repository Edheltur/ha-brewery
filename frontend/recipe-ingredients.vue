<script setup lang="ts">
import { computed } from "vue";
import type { RecipeResult } from "./websocket/models.jsonschema";
import type { useI18n } from "./localization";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  language: string;
  numberFormat?: string;
  i18n: ReturnType<typeof useI18n>;
  lists: boolean;
}>();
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

const number = computed(() => {
  const locale = {
    comma_decimal: "en-US",
    decimal_comma: "de-DE",
    space_comma: "fr-FR",
    system: undefined,
  };
  const format = props.numberFormat;
  const language =
    format && Object.hasOwn(locale, format)
      ? locale[format as keyof typeof locale]
      : props.language.replaceAll("_", "-");
  return new Intl.NumberFormat(language, {
    useGrouping: format !== "none",
    maximumSignificantDigits: 15,
  });
});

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
