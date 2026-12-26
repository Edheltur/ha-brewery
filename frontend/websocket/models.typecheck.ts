import { recipe } from "../domain/models/models.typecheck";
import { callBreweryWS, type HomeAssistant } from "./home-assistant";
import type { Commands, RecipePreview, RecipeResult } from "./models.jsonschema";

export function checkRecipeResult() {
  const valid: RecipeResult = { recipe, revision: 1 };
  // @ts-expect-error The revision must be numeric.
  const invalid: RecipeResult = { recipe, revision: "1" };
  return [valid, invalid];
}

export async function checkBreweryCommands(hass: HomeAssistant) {
  const previews: RecipePreview[] = await callBreweryWS(hass, {
    type: "brewery/recipes/preview",
    document: "{}",
  });
  const result = await callBreweryWS(hass, {
    type: "brewery/recipes/reimport",
    document: "{}",
    position: 0,
    recipe_id: "stout",
    expected_revision: 1,
  });
  const revision: number = result.revision;
  const list: Commands["brewery/recipes/list"]["result"] = await callBreweryWS(hass, {
    type: "brewery/recipes/list",
  });

  // @ts-expect-error Unknown command.
  await callBreweryWS(hass, { type: "brewery/recipes/remove", recipe_id: "stout" });
  // @ts-expect-error Reimport requires an expected revision.
  await callBreweryWS(hass, {
    type: "brewery/recipes/reimport",
    document: "{}",
    position: 0,
    recipe_id: "stout",
  });
  // @ts-expect-error List takes no parameters.
  await callBreweryWS(hass, { type: "brewery/recipes/list", recipe_id: "stout" });
  // @ts-expect-error The position must be numeric.
  await callBreweryWS(hass, { type: "brewery/recipes/import", document: "{}", position: "0" });
  // @ts-expect-error The result of reimport is a single recipe result.
  result.map((item) => item.name);

  return { previews, revision, list };
}

export async function checkBatchPlanningCommands(hass: HomeAssistant) {
  const batches = await callBreweryWS(hass, { type: "brewery/batches/list" });
  const ids: string[] = batches.map((batch) => batch.batch_id);
  // @ts-expect-error List takes no parameters.
  await callBreweryWS(hass, { type: "brewery/batches/list", batch_id: "stout" });
  const form = await callBreweryWS(hass, {
    type: "brewery/batches/create_form",
    recipe_id: "stout",
  });
  const result = await callBreweryWS(hass, {
    type: "brewery/batches/get",
    batch_id: "stout",
  });
  const mash = result.batch.water_plan?.mash_water_volume;
  const mashTemperature: number | undefined = mash?.temperature.value;
  const parameters = { batch_id: result.batch.id, expected_revision: result.revision };
  if (result.recipe_revision !== undefined) {
    await callBreweryWS(hass, {
      type: "brewery/batches/start",
      ...parameters,
      expected_recipe_revision: result.recipe_revision,
    });
  }
  // @ts-expect-error Start also guards the live recipe revision.
  await callBreweryWS(hass, { type: "brewery/batches/start", ...parameters });
  // @ts-expect-error Updating water requires an explicit reserve.
  await callBreweryWS(hass, {
    type: "brewery/batches/set_water_volumes",
    ...parameters,
    mash_water_volume: 10,
    sparge_water_volume: 0,
  });
  return { ids, schema: form.form.schema, edit: result.edit_form?.data, mashTemperature };
}

export async function checkBrewCommands(hass: HomeAssistant) {
  const state = await callBreweryWS(hass, { type: "brewery/brews/get", batch_id: "batch" });
  const result = await callBreweryWS(hass, {
    type: "brewery/brews/execute",
    batch_id: state.batch_id,
    expected_revision: state.revision,
    action: "measure_volume",
    values: { value: 0 },
  });
  const revision: number = result.state.revision;
  const skipped: string[] =
    result.outcome === "confirmation_required" ? result.skipped_actions : [];
  // @ts-expect-error Journal edits must include an expected revision.
  await callBreweryWS(hass, {
    type: "brewery/brews/correct_entry",
    batch_id: state.batch_id,
    entry_id: "entry",
    values: { value: 0 },
  });
  return { revision, skipped };
}

export async function checkBrewReportCommand(hass: HomeAssistant) {
  const report = await callBreweryWS(hass, { type: "brewery/brews/report", batch_id: "batch" });
  const extractMass: number | null = report.extract.fermenters_estimate.mass_kg;
  const yieldPerKg: number | null = report.extract.boil_end.extract_kg_per_kg;
  const delta: number | null = report.extract.brewhouse_efficiency_delta_pp;
  type Issue = (typeof report.conclusion_issues)[number];
  const reason: Issue["reason"] = "wort_changed_after_boil";
  const waterConclusion: Issue = {
    conclusion: "mash_water_ratio",
    point: "mashing",
    reason: "missing_fact",
    subject: "mash_water",
  };
  // @ts-expect-error Reason codes are a closed union.
  const unknownReason: Issue["reason"] = "missing";
  const cooling: number[] = report.cooling.map((point) => point.temperature_c);
  await callBreweryWS(hass, {
    type: "brewery/brews/report",
    batch_id: "batch",
    // @ts-expect-error The read command has no revision precondition.
    expected_revision: 3,
  });
  return { extractMass, yieldPerKg, delta, reason, waterConclusion, unknownReason, cooling };
}

export async function checkHopPackageCommands(hass: HomeAssistant) {
  const facts = { name: "Northern Brewer", observed_on: "2026-12-26", declared_aa_pct: 0 };
  const created = await callBreweryWS(hass, { type: "brewery/hop_packages/create", facts });
  const package_id: string = created.package.id;
  const revision: number = created.revision;
  const updated = await callBreweryWS(hass, {
    type: "brewery/hop_packages/update",
    package_id,
    expected_revision: revision,
    facts,
    selection: null,
  });
  const catalogSlug: string | undefined = updated.package.catalog?.key.slug;
  // @ts-expect-error Deleting the passport requires a matching revision.
  await callBreweryWS(hass, { type: "brewery/hop_packages/delete", package_id });
  return { package_id, revision, catalogSlug };
}
