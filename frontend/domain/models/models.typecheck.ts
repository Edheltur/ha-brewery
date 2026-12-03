import type { Batch, Brew, Localization, Recipe } from "./models.jsonschema";
import { useI18n } from "../../localization";
import type { RecipeResult } from "../../websocket/models.jsonschema";

const recipe: Recipe = {
  id: "cascade",
  beerjson: {
    name: "Cascade",
    type: "all grain",
    author: "Brewery",
    batch_size: { value: 20, unit: "l" },
    efficiency: { brewhouse: { value: 70, unit: "%" } },
    ingredients: {
      fermentable_additions: [
        {
          name: "Pale Ale",
          type: "grain",
          amount: { value: 4.5, unit: "kg" },
          yield: { fine_grind: { value: 80, unit: "%" } },
          color: { value: 6, unit: "EBC" },
        },
      ],
    },
  },
};

export function checkRecipeResult() {
  const valid: RecipeResult = { recipe, revision: 1 };
  // @ts-expect-error Revision belongs to the WebSocket result and must be numeric.
  const invalid: RecipeResult = { recipe, revision: "1" };
  // @ts-expect-error BeerJSON requires the recipe author.
  const incomplete: Recipe["beerjson"] = { ...recipe.beerjson, author: undefined };
  // @ts-expect-error BeerJSON constrains nested volume units.
  const wrongUnit: Recipe["beerjson"]["batch_size"] = { value: 20, unit: "kg" };
  return [valid, invalid, incomplete, wrongUnit];
}

type Entry = Brew["journal"][number];
const context = { id: "entry", stage: "boil", occurred_at: "2026-12-03T11:00:00Z" };

export function checkJournal(entry: Entry) {
  const volume: Entry = {
    ...context,
    type: "measurement",
    metric: "volume",
    value: { value: 20, unit: "l" },
  };
  const acid: Entry = {
    ...context,
    type: "ingredient_added",
    ingredient_kind: "acid",
    ingredient: "citric_acid",
    amount: { value: 100, unit: "mg" },
  };
  // @ts-expect-error The measurement unit must match the measured quantity.
  const wrongUnit: Entry = { ...volume, value: { value: 20, unit: "kg" } };
  // @ts-expect-error A density reading requires an instrument and temperature.
  const noInstrument: Entry = {
    ...context,
    type: "measurement",
    metric: "density",
    value: { value: 1.05, unit: "sg" },
  };
  // @ts-expect-error A recipe addition requires the index of the ingredient.
  const noIndex: Entry = { ...context, type: "ingredient_added", ingredient_kind: "hop" };
  // @ts-expect-error A dry acid dose cannot use a volume unit.
  const wrongDose: Entry = { ...acid, amount: { value: 100, unit: "ml" } };
  if (entry.type === "ingredient_added" && entry.ingredient_kind === "acid") {
    const unit: "mg" | "ml" = entry.amount.unit;
    return unit;
  }
  if (entry.type === "measurement" && entry.metric === "volume") {
    const value: number = entry.value.value;
    return value;
  }
  return [wrongUnit, noInstrument, noIndex, wrongDose];
}

export function checkLocalization(catalog: Localization, batch: Batch) {
  const text: string = catalog.ui.actions.refresh;
  const { t } = useI18n(() => "en");
  t("ui.actions.refresh");
  // @ts-expect-error A typo in a closed map is a type error.
  t("ui.actions.refersh");
  // @ts-expect-error Dynamic entries go through the data-driven lookup.
  t("bjcp.styles.2021.21b.specialty_ipa_belgian_ipa.title");
  return [text, batch];
}
