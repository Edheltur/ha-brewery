import type { Batch, Brew, Localization, Recipe } from "./models.jsonschema";

export const recipe: Recipe = {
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

export function checkRecipe() {
  // @ts-expect-error BeerJSON requires the recipe author.
  const incomplete: Recipe["beerjson"] = { ...recipe.beerjson, author: undefined };
  // @ts-expect-error BeerJSON constrains nested volume units.
  const wrongUnit: Recipe["beerjson"]["batch_size"] = { value: 20, unit: "kg" };
  return [incomplete, wrongUnit];
}

type Entry = Brew["journal"][number];
const context = { id: "entry", stage: "boil", occurred_at: "2026-12-03T11:00:00Z" };

export function checkJournal(entry: Entry) {
  const volume: Entry = {
    ...context,
    type: "measurement",
    metric: "volume",
    value: { volume: { value: 20, unit: "l" }, temperature: { value: 100, unit: "C" } },
  };
  const acid: Entry = {
    ...context,
    type: "ingredient_added",
    ingredient_kind: "acid",
    ingredient: "citric_acid",
    amount: { value: 100, unit: "mg" },
  };
  const wrongUnit: Entry = {
    ...volume,
    value: {
      ...volume.value,
      // @ts-expect-error The measurement unit must match the measured quantity.
      volume: { value: 20, unit: "kg" },
    },
  };
  // @ts-expect-error Volume measurements require temperature, including for zero.
  const missingTemperature: Entry = { ...volume, value: { volume: { value: 0, unit: "l" } } };
  // @ts-expect-error A density reading requires an instrument and temperature.
  const noInstrument: Entry = {
    ...context,
    type: "measurement",
    metric: "density",
    value: { value: 1.05, unit: "sg" },
  };
  // @ts-expect-error A recipe addition requires the index of the ingredient.
  const noIndex: Entry = { ...context, type: "ingredient_added", ingredient_kind: "hop" };
  // @ts-expect-error A volume measurement must include its reading.
  const noReading: Entry = { ...context, type: "measurement", metric: "volume" };
  // @ts-expect-error A dry acid dose cannot use a volume unit.
  const wrongDose: Entry = { ...acid, amount: { value: 100, unit: "ml" } };
  if (entry.type === "ingredient_added" && entry.ingredient_kind === "acid") {
    const unit: "mg" | "ml" = entry.amount.unit;
    return unit;
  }
  if (entry.type === "measurement" && entry.metric === "volume") {
    const value: number = entry.value.volume.value;
    return value;
  }
  return [wrongUnit, missingTemperature, noInstrument, noIndex, noReading, wrongDose];
}

export type DocumentModels = [Batch, Localization];
