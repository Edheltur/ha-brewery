import {
  params,
  recipe,
  numericEditors,
  batchShopping,
  brew,
  batchStatus,
  date,
  exportDates,
  startedAt,
  precisionSummary,
  hopReport,
  blockerScenario,
  waterPlanning,
  volumeField,
} from "./scenario.js";
import { notesMode, notesBeforeStart, scaledNotesRecipe } from "./recipes.js";
import {
  startHop,
  startHopPlan,
  assignedRange,
  hopEditorQa,
  hopPlanRevision,
  initialRangePlan,
  savedRangePlan,
  hopPlanningFields,
} from "./hops.js";
import { startedHopBatch, hopRefinementReport, reportHopName } from "./brew.js";
import { waterBatch } from "./water.js";
import { carbonationActions, carbonationSnapshot } from "./carbonation.js";
import { pendingPreparation, preparationRevision, preparationFields } from "./shopping.js";
import { fermentationJournal } from "./fermentation.js";
import { connection } from "../connection.js";
const extractPlanning = params.has("extractPlanning");
const meadPlanning = params.has("meadPlanning");
const missingJuice = meadPlanning && params.has("missingJuice");
const meadJuice = {
  name: "Apple juice",
  type: "juice",
  amount: { value: missingJuice ? 0 : 18, unit: "l" },
};
let extractProcess;
let extractRevision = 5;
let extractRecipeRevision = 1;
let extractMainWater = 20;
let authorExtractBoil;

let startProjection = {};
let failBatchRead = false;

export function setStartProjection(next) {
  startProjection = next;
}
export function setBatchReadFailure(fail) {
  failBatchRead = fail;
}
export function installExtractControls(client) {
  if (extractPlanning)
    window.fixture.planExtractWater = () => {
      extractMainWater = 20;
      extractRevision++;
      connection.dispatchEvent(new Event("ready"));
    };
  if (extractPlanning)
    window.fixture.reimportExtract = () =>
      client.callWS({
        type: "brewery/recipes/reimport",
        recipe_id: recipe.id,
        expected_revision: extractRecipeRevision,
        position: 0,
        document: JSON.stringify({
          beerjson: {
            recipes: [
              {
                ...recipe.beerjson,
                type: "extract",
                boil: { boil_time: { value: 57, unit: "min" } },
              },
            ],
          },
        }),
      });
}

export const planningHandlers = {
  "brewery/batches/list"() {
    return brew || params.has("batch")
      ? [
          {
            batch_id: "batch-1",
            recipe_id: "stout",
            recipe_name: "Dry stout",
            planned_at: date,
            status: startedHopBatch ? "active" : batchStatus,
            revision: startedHopBatch ? 6 : 5,
            ...(params.has("fermentationPair") && {
              fermenter_preparations: fermentationJournal(),
            }),
          },
          ...(hopReport || carbonationActions
            ? [
                {
                  batch_id: "batch-2",
                  recipe_id: "stout",
                  recipe_name: "Other stout",
                  planned_at: date,
                  status: batchStatus,
                  revision: 5,
                },
              ]
            : []),
        ]
      : [];
  },
  "brewery/batches/create_form"() {
    if (!params.has("spacingCreation")) throw new Error("Unexpected batch creation form");
    return {
      form: {
        schema: [
          { name: "planned_at", label_key: "brew.fields.planned_at", selector: { datetime: {} } },
          {
            ...volumeField,
            name: "mash_water_volume",
            required: true,
            selector: {
              number: { mode: "box", min: 0.1, step: "any", unit_of_measurement: "l" },
            },
          },
        ],
        data: { planned_at: "2026-10-25T02:00:00" },
      },
      recipe_name: recipe.beerjson.name,
      recipe_heading: { id: recipe.id, name: recipe.beerjson.name, revision: 1, glass: "pint" },
      batch_size: { value: 20, unit: "l" },
      recipe_revision: 1,
      water_targets: {},
    };
  },
  "brewery/batches/confirm_process"(msg) {
    if (meadPlanning) {
      if (
        missingJuice ||
        msg.expected_recipe_revision !== 1 ||
        msg.expected_revision !== extractRevision
      ) {
        throw { code: "planning_conflict" };
      }
      extractProcess = {
        mode: msg.mode,
        recipe_id: recipe.id,
        recipe_revision: 1,
        duration_seconds: msg.duration_seconds,
        temperature_c: msg.temperature_c,
        liquid_base_confirmed: msg.liquid_base_confirmed,
      };
      return { batch: { id: msg.batch_id }, revision: ++extractRevision };
    }
    if (!extractPlanning) throw Error(msg.type);
    if (msg.expected_recipe_revision !== extractRecipeRevision) throw { code: "planning_conflict" };
    if (extractRevision === 6) extractRevision++;
    if (msg.expected_revision !== extractRevision) throw { code: "planning_conflict" };
    if (extractRevision === 9) {
      return new Promise((resolve) => {
        window.fixture.reconnectExtract = () => {
          connection.connected = false;
          connection.dispatchEvent(new Event("disconnected"));
          extractProcess = {
            mode: "heat",
            recipe_id: recipe.id,
            recipe_revision: 1,
            duration_seconds: 960,
            temperature_c: 74,
          };
          extractRevision = 11;
          connection.connected = true;
          connection.dispatchEvent(new Event("ready"));
        };
        window.fixture.releaseExtract = () =>
          resolve({
            batch: { id: msg.batch_id, clarifications: { process: { mode: "mix" } } },
            revision: 10,
          });
      });
    }
    extractProcess = {
      mode: msg.mode,
      recipe_id: recipe.id,
      recipe_revision: extractRecipeRevision,
      duration_seconds: msg.duration_seconds,
      temperature_c: msg.temperature_c,
    };
    return { batch: { id: msg.batch_id }, revision: ++extractRevision };
  },
  async "brewery/batches/get"(msg) {
    const pending = pendingPreparation();
    if (pending) await pending;
    if (hopEditorQa && window.fixture.holdHopRead) await window.fixture.holdHopRead.promise;
    const rangeReadback = structuredClone(savedRangePlan ?? initialRangePlan);
    if (assignedRange && savedRangePlan) window.fixture.rangeReadback = rangeReadback;
    if (startedHopBatch) return structuredClone(startedHopBatch);
    if (waterPlanning) return waterBatch();
    if (failBatchRead) {
      failBatchRead = false;
      throw { code: "unauthorized" };
    }
    const carbonation = carbonationActions ? carbonationSnapshot(msg.batch_id) : undefined;
    return {
      batch: {
        id: hopReport || carbonationActions ? msg.batch_id : "batch-1",
        ...(carbonationActions && {
          carbonations: carbonation?.batch.carbonations,
        }),
        ...(extractProcess && { clarifications: { process: extractProcess } }),
        ...(meadPlanning && {
          water_plan: Object.fromEntries(
            ["mash_water_volume", "sparge_water_volume", "sparge_water_reserve_volume"].map(
              (field) => [
                field,
                { volume: { value: 0, unit: "l" }, temperature: { value: 20, unit: "C" } },
              ],
            ),
          ),
        }),
        ...(rangeReadback && { hop_plan: rangeReadback }),
        ...(startHop !== null && { hop_plan: startHopPlan }),
        ...(notesMode && params.has("scale") && { recipe_scale: Number(params.get("scale")) }),
        ...(hopReport &&
          precisionSummary && {
            hop_plan_at_start: "plan",
            hop_plan: {
              additions: [
                { recipe_addition_index: 0, variety: reportHopName, package_id: "precision" },
              ],
              packages: {
                precision: {
                  passport: { facts: {} },
                  evaluated_on: "2026-10-25",
                  aging_version: "garetz-1",
                  aging: { factor: 0.9773345336599928 },
                },
              },
            },
          }),
        ...(hopRefinementReport && {
          hop_plan_at_start: "plan",
          hop_plan: {
            additions: [
              { recipe_addition_index: 0, variety: reportHopName, grams: 31.5 },
              { recipe_addition_index: 1, variety: "Saaz", grams: 12 },
            ],
            packages: {},
          },
        }),
        brew:
          batchStatus === "planned" || notesBeforeStart
            ? { recipe_id: recipe.id, planned_at: date }
            : {
                recipe: params.has("overviewMetrics")
                  ? {
                      ...recipe,
                      beerjson: {
                        ...recipe.beerjson,
                        original_gravity: { value: 1.052, unit: "sg" },
                        final_gravity: { value: 1.012, unit: "sg" },
                        alcohol_by_volume: { value: 5.2, unit: "%" },
                        ibu_estimate: { value: { value: 31, unit: "IBUs" } },
                        color_estimate: { value: 123.4, unit: "EBC" },
                      },
                    }
                  : (scaledNotesRecipe ?? recipe),
                planned_at: date,
                ...(!params.has("missingExportStart") && { started_at: startedAt }),
                journal: fermentationJournal(),
              },
      },
      revision: batchShopping
        ? preparationRevision
        : extractPlanning || meadPlanning
          ? extractRevision
          : (carbonation?.revision ?? hopPlanRevision),
      ...((extractPlanning || meadPlanning) && {
        effective_recipe: {
          ...recipe,
          beerjson: {
            ...recipe.beerjson,
            type: meadPlanning ? "mead" : "extract",
            ...(meadPlanning && {
              ingredients: { ...recipe.beerjson.ingredients, fermentable_additions: [meadJuice] },
            }),
            boil: authorExtractBoil,
          },
        },
        recipe_revision: extractRecipeRevision,
        ...(extractPlanning && { extract_main_water_required: extractMainWater <= 0 }),
        water_scaling_mode: "total",
        water_plan_status: "manual",
        ...(meadPlanning &&
          !extractProcess?.liquid_base_confirmed && {
            juice_base_status: missingJuice ? "missing" : "confirmation_required",
          }),
        process_selection:
          extractProcess?.recipe_revision === extractRecipeRevision
            ? { mode: extractProcess.mode, status: "ready" }
            : {
                mode: authorExtractBoil ? "boil" : "mix",
                status: meadPlanning ? "ready" : "confirmation_required",
              },
      }),
      ...hopPlanningFields(rangeReadback),
      ...(params.has("overviewMetrics") && {
        effective_hop_ibu: 26.4,
        diagnostics: [
          {
            code: "bjcp",
            severity: "warning",
            ranges: [{ metric: "color", min: 40, max: 80, value: 123.4, unit: "EBC" }],
          },
        ],
      }),
      recipe_name: recipe.beerjson.name,
      ...(batchShopping && {
        effective_recipe: {
          ...recipe,
          beerjson: {
            ...recipe.beerjson,
            name: window.fixture.longBatchHeading
              ? "QA-R5-A · Кармелита " + "ДлинноеНазвание".repeat(4)
              : "QA-R5-A · Кармелита",
          },
        },
        bjcp_style: {
          edition: 2021,
          code: "16A",
          name: window.fixture.longBatchHeading
            ? "Sweet Stout " + "LongStyle".repeat(7)
            : "Sweet Stout",
          name_ru: window.fixture.longBatchHeading
            ? "Сладкий стаут " + "ДлинныйСтиль".repeat(7)
            : "Сладкий стаут",
          official_url: "https://www.bjcp.org/style/2021/16/16A/",
        },
      }),
      completed_brew: batchStatus === "completed",
      ...(notesBeforeStart &&
        !params.has("notesUnavailable") && {
          effective_recipe: scaledNotesRecipe,
        }),
      ...(batchStatus === "planned" && {
        ...(notesMode && { effective_recipe: scaledNotesRecipe }),
        ...(!notesMode && numericEditors && !batchShopping && { effective_recipe: recipe }),
        ...preparationFields(),
        edit_form: {
          schema: [
            {
              name: "planned_at",
              label_key: "brew.fields.planned_at",
              selector: { datetime: {} },
            },
          ],
          data: { planned_at: exportDates ? "2026-10-24T16:00:00" : "2026-10-25T02:00:00" },
        },
        ...(hopEditorQa && {
          water_plan_status: window.fixture.hopWaterRequired ? "required" : "manual",
        }),
        start_form: {
          schema: params.has("spacingStart")
            ? [
                {
                  name: "instruments",
                  label_key: "ui.planning.instruments",
                  selector: {
                    select: {
                      multiple: true,
                      options: [
                        {
                          value: "hydrometer_sg_20c",
                          label_key: "instruments.hydrometer_sg_20c.title",
                        },
                      ],
                    },
                  },
                },
              ]
            : [],
          data: {},
        },
        ...(params.has("staleHopStart") && {
          recipe_revision: 1,
          water_plan_status: "manual",
          hop_plan_outdated: startHop !== "current",
        }),
        ...(blockerScenario && {
          recipe_revision: 1,
          water_plan_status: "manual",
          ...startProjection,
        }),
      }),
    };
  },
  "brewery/recipes/reimport"(msg) {
    if (!extractPlanning || msg.expected_revision !== extractRecipeRevision)
      throw { code: "planning_conflict" };
    const document = JSON.parse(msg.document);
    authorExtractBoil = structuredClone(document.beerjson.recipes[msg.position].boil);
    extractRecipeRevision++;
    extractRevision++;
    extractMainWater = 0;
    return {
      recipe: { ...recipe, beerjson: document.beerjson.recipes[msg.position] },
      revision: extractRecipeRevision,
    };
  },
};
