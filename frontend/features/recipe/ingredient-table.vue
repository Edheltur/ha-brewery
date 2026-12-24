<script setup lang="ts">
import IngredientIcon from "./ingredient-icon.vue";
import { fermentableAppearanceKind } from "./ingredient-appearance";
import { computed } from "vue";
import type { BreweryLocalization } from "../../shared/localization/localization";
import {
  calculatedIngredientContext,
  createQuantityFormatter,
} from "../../shared/formatting/quantity-format";
import type { RecipeResult } from "../../websocket/models.jsonschema";

type Recipe = RecipeResult["recipe"]["beerjson"];
const props = defineProps<{
  recipe: Recipe;
  comparison?: Recipe;
  scaled?: boolean;
  language: string;
  numberFormat?: string;
  i18n: BreweryLocalization;
}>();

const categories = [
  ["fermentable_additions", "ui.catalog.fermentables", "malt", "fermentable"],
  ["hop_additions", "ui.catalog.hops", "hop", "ingredientDose"],
  ["culture_additions", "ui.catalog.cultures", "culture", "ingredientDose"],
  ["miscellaneous_additions", "ui.catalog.miscellaneous", "miscellaneous", "ingredientDose"],
] as const;
const format = computed(() =>
  createQuantityFormatter(props.i18n, props.language, props.numberFormat),
);
function amountText(
  amount: Readonly<{ value: number; unit: string }> | undefined,
  context: "grain" | "fermentable" | "ingredientDose",
  calculated: boolean,
) {
  return format.value.quantity(
    amount,
    calculated && amount ? calculatedIngredientContext(amount.unit, context) : context,
  );
}

const rows = computed(() =>
  categories.flatMap(([field, label, kind, context]) => {
    const source = props.recipe.ingredients[field] ?? [];
    const effective = props.comparison?.ingredients[field];
    // Scaling preserves the order of every addition within its category.
    return source.flatMap((item, index) => {
      if ("type" in item && item.type === "water agent") return [];
      const doseContext =
        context === "fermentable" && "type" in item && item.type === "grain" ? "grain" : context;
      const scaled = effective?.[index]?.amount;
      return [
        {
          key: `${field}:${index}`,
          name: item.name,
          label: props.i18n.t(label),
          kind:
            field === "fermentable_additions"
              ? fermentableAppearanceKind("type" in item ? item.type : undefined)
              : kind,
          color: "color" in item ? item.color : undefined,
          amount: amountText(
            item.amount,
            props.scaled ? doseContext : context,
            props.scaled === true,
          ),
          effective: amountText(scaled, doseContext, scaled?.value !== item.amount?.value),
        },
      ];
    });
  }),
);
const authorWaterTreatment = computed(() =>
  props.comparison
    ? []
    : (props.recipe.ingredients.miscellaneous_additions ?? []).filter(
        (item) => item.type === "water agent",
      ),
);
</script>

<template>
  <p v-if="!rows.length && !authorWaterTreatment.length">{{ i18n.t("ui.catalog.empty") }}</p>
  <table v-else class="ingredient-table" :class="{ comparison }">
    <thead>
      <tr>
        <th scope="col">{{ i18n.t("brew.journal.fields.ingredient") }}</th>
        <th scope="col" class="amount">
          {{ i18n.t(comparison ? "recipe.title" : "recipe.fields.amount") }}
        </th>
        <th v-if="comparison" scope="col" class="amount">{{ i18n.t("batch.title") }}</th>
      </tr>
    </thead>
    <tbody v-if="rows.length">
      <tr v-for="row in rows" :key="row.key">
        <th scope="row">
          <span class="ingredient">
            <IngredientIcon :kind="row.kind" :color="row.color" :label="row.label" />
            <span>{{ row.name }}</span>
          </span>
        </th>
        <td class="amount">{{ row.amount ?? "—" }}</td>
        <td v-if="comparison" class="amount">{{ row.effective ?? "—" }}</td>
      </tr>
    </tbody>
    <tbody v-if="authorWaterTreatment.length" class="author-water-treatment">
      <tr>
        <th scope="rowgroup" colspan="2" class="reference">
          {{ i18n.t("recipe.author_water_treatment.title") }}
          <span>{{ i18n.t("recipe.author_water_treatment.reference_only") }}</span>
        </th>
      </tr>
      <tr v-for="(item, index) in authorWaterTreatment" :key="index">
        <th scope="row">
          <span class="ingredient">
            <IngredientIcon kind="water" />
            <span>{{ item.name }}</span>
          </span>
        </th>
        <td class="amount">{{ format.quantity(item.amount, "source") }}</td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
table {
  border-collapse: collapse;
  table-layout: fixed;
  inline-size: 100%;
  margin-block: var(--ha-space-2, 8px);
  line-height: 1.3;
}
th,
td {
  padding-block: var(--ha-space-1, 4px);
  text-align: start;
  vertical-align: top;
  overflow-wrap: anywhere;
}
thead {
  border-block-end: 1px solid var(--divider-color, currentColor);
}
tbody th {
  font-weight: normal;
}
.amount {
  padding-inline-start: var(--ha-space-2, 8px);
  text-align: end;
  font-variant-numeric: tabular-nums;
}
thead .amount {
  inline-size: 36%;
}
.comparison thead .amount {
  inline-size: 25%;
}
.ingredient {
  display: flex;
  align-items: flex-start;
  gap: var(--ha-space-1, 4px);
}
.ingredient ha-icon {
  flex: none;
  --mdc-icon-size: 1em;
}
.ingredient > span {
  min-inline-size: 0;
}
.reference {
  padding-block-start: var(--ha-space-2, 8px);
  font-weight: 500;
}
.reference span {
  display: block;
  color: var(--secondary-text-color, inherit);
  font-weight: normal;
  font-size: var(--ha-font-size-s, 12px);
}
</style>
