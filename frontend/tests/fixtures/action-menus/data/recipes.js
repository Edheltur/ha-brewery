import { params, recipe, numericEditors, buttonStyles, brew } from "./scenario.js";
import { configureHopRecipe } from "./hops.js";
import { connection } from "../connection.js";

export { recipe };
configureHopRecipe();
export const notesMode = params.get("recipeNotes");
if (notesMode) {
  recipe.beerjson = await fetch("./recipe-notes.json").then((response) => response.json());
  if (notesMode === "sparse") {
    recipe.beerjson.notes = " ";
    delete recipe.beerjson.mash;
    delete recipe.beerjson.boil.notes;
    delete recipe.beerjson.fermentation.notes;
    recipe.beerjson.fermentation.fermentation_steps = [];
    delete recipe.beerjson.packaging.description;
  }
  if (notesMode === "single" || notesMode === "empty") {
    for (const profile of ["mash", "boil", "fermentation", "packaging"]) {
      delete recipe.beerjson[profile];
    }
    if (notesMode === "empty") recipe.beerjson.notes = " ";
  }
}
export const notesBeforeStart = params.has("notesBeforeStart");
let catalogRecipe = recipe;
export const scaledNotesRecipe = notesMode ? structuredClone(recipe) : undefined;
if (scaledNotesRecipe && params.get("scale") !== "1") {
  scaledNotesRecipe.beerjson.ingredients.fermentable_additions.at(-1).amount.value = 750;
}
if (params.has("recipeComposition")) {
  catalogRecipe.beerjson.batch_size = { value: 20, unit: "l" };
  catalogRecipe.beerjson.ingredients.fermentable_additions[0].name =
    "Pale malt with a deliberately long ingredient name for the compact recipe layout";
}

let failRecipeRead = false;
let recipeWater = { revision: 1, targets: { calcium: 55 } };
const secondNotesRecipe =
  notesMode === "single"
    ? {
        ...recipe,
        id: "other-notes",
        beerjson: { ...recipe.beerjson, name: "Other recipe", notes: "Текст второго рецепта." },
      }
    : undefined;
if (notesMode) {
  window.refreshRecipeNotes = (notes, packaging) => {
    catalogRecipe = {
      ...recipe,
      beerjson: {
        ...recipe.beerjson,
        notes,
        ...(packaging && { packaging: { name: "Packaging", notes: packaging } }),
      },
    };
    recipeWater = { ...recipeWater, revision: recipeWater.revision + 1 };
    connection.dispatchEvent(new Event("ready"));
  };
  window.setRecipeNotesConnected = (connected) => {
    connection.connected = connected;
    connection.dispatchEvent(new Event(connected ? "ready" : "disconnected"));
  };
}

export function refuseRecipeRefresh() {
  failRecipeRead = true;
  connection.dispatchEvent(new Event("ready"));
}
function exportDocument() {
  return new Promise((resolve, reject) => {
    window.refuse = () => reject({ code: "unauthorized" });
    window.accept = () => resolve({ name: "Dry stout", document: "{}" });
  });
}

export const recipeHandlers = {
  "brewery/recipes/list"() {
    return brew || (buttonStyles && params.has("empty"))
      ? []
      : [
          { id: "stout", name: "Dry stout", revision: 1, glass: "pint" },
          ...(secondNotesRecipe
            ? [{ id: secondNotesRecipe.id, name: "Other recipe", revision: 1, glass: "pint" }]
            : []),
        ];
  },
  "brewery/recipes/set_water_targets"(msg) {
    if (!buttonStyles) throw Error(msg.type);
    return new Promise((resolve) => {
      window.acceptWaterTargets = () => {
        recipeWater = { revision: recipeWater.revision + 1, targets: msg.values };
        resolve({ recipe, revision: recipeWater.revision });
      };
    });
  },
  "brewery/recipes/get"(msg) {
    if (failRecipeRead) throw { code: "unauthorized" };
    return {
      recipe:
        secondNotesRecipe && msg.recipe_id === secondNotesRecipe.id
          ? secondNotesRecipe
          : catalogRecipe,
      revision: recipeWater.revision,
      ...(params.has("recipeComposition") && {
        normalized_ingredients: catalogRecipe.beerjson.ingredients.fermentable_additions.map(
          (_, index) => ({ array: "fermentable_additions", index, value: 75, unit: "g/l" }),
        ),
      }),
      water: {
        targets: recipeWater.targets,
        author: numericEditors
          ? [{ name: "Author water", values: { calcium: 13.987654321098764, bicarbonate: 80 } }]
          : [],
        catalog: params.has("spacingProfiles")
          ? [
              {
                name: "pale_hoppy",
                kind: "functional",
                styles: [],
                values: { sulfate: 150, chloride: 50, calcium: 80 },
                matches_style: true,
              },
              {
                name: "dark_malty",
                kind: "functional",
                styles: [],
                values: { sulfate: 50, chloride: 100, calcium: 65 },
                matches_style: false,
              },
              {
                name: "west_coast_ipa",
                kind: "functional",
                styles: [],
                values: {
                  calcium: 109,
                  magnesium: 10,
                  sodium: 11,
                  chloride: 59,
                  sulfate: 236,
                  bicarbonate: 10,
                },
                matches_style: false,
              },
              {
                name: "pilsen",
                kind: "historical",
                styles: [],
                values: { sulfate: 5, chloride: 5, calcium: 7 },
                matches_style: false,
              },
            ]
          : [],
      },
    };
  },
  "brewery/recipes/preview"() {
    if (!params.has("spacingImport")) throw new Error("Unexpected recipe preview");
    return [
      { position: 0, name: "One" },
      { position: 1, name: "Two" },
    ];
  },
  "brewery/recipes/diagnose_water_targets"() {
    return {};
  },
  "brewery/batches/export": exportDocument,
  "brewery/recipes/export": exportDocument,
};
