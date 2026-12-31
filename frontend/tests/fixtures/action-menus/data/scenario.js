import { findScene, profile } from "../gallery/scenes.js";

// Every page has its own ES module instances and mutable recipe.
const query = new URLSearchParams(location.search);
const sceneId = query.get("scene");
export const scene = findScene(sceneId);
if (sceneId !== null && !scene) throw Error(`Unknown gallery scene: ${sceneId}`);
export const galleryProfile = scene && profile(query);
export const params = scene ? new URLSearchParams(scene.fixture) : query;
if (galleryProfile) {
  params.set("lang", galleryProfile.lang);
  if (galleryProfile.theme === "dark") params.set("dark", "");
}
export const language = params.get("lang") || "en";
export const buttonStyles = params.has("buttonStyles");
export const batchShopping = params.has("batchShopping");
export const numericEditors = params.has("numericEditors");
export const brew = params.has("brew");
export const batchStatus = params.get("batch") ?? "active";
export const date = "2026-10-25T02:00:00Z";
export const exportDates = params.has("exportDates");
export const regionalClock = params.has("regionalHopClock");
export const timeZone = regionalClock
  ? "Asia/Yekaterinburg"
  : exportDates && batchStatus === "planned"
    ? "Pacific/Honolulu"
    : "Europe/Riga";
export const startedAt = exportDates ? "2026-10-26T22:30:00Z" : date;
export const endedAt = exportDates ? "2026-10-28T01:00:00Z" : date;
export const precisionSummary = params.has("precisionSummary");
export const primingVisual = params.has("primingVisual");
export const recipe = {
  id: "stout",
  target_ions: { unit: "mg/l", values: { calcium: 55 } },
  beerjson: {
    name: "Dry stout",
    ingredients: {
      ...(numericEditors && {
        hop_additions: [
          { name: "Cascade", amount: { value: 62.5, unit: "g" }, alpha_acid: { value: 5.7 } },
        ],
      }),
      fermentable_additions: [
        { name: "Pale malt", type: "grain", amount: { value: 3.8, unit: "kg" } },
      ],
    },
  },
};
export const numberField = {
  name: "value",
  label_key: "brew.journal.fields.volume",
  selector: { number: { mode: "box", step: "any" } },
};
export const volumeField = {
  ...numberField,
  name: "volume",
  selector: { number: { mode: "box", step: "any", unit_of_measurement: "l" } },
};
export const hopReport = params.has("hopReport");
export const nonGrainReport = params.get("nonGrainReport");
export const brewHopRefinement = params.has("brewHopRefinement");
export const blockerScenario = params.has("blockers");
export const waterPlanning = params.get("waterPlanning");
export const technologyInline = params.has("technologyInline");
