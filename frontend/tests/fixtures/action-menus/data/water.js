import { params, recipe, date, waterPlanning, technologyInline } from "./scenario.js";
import { rangeHop, startHopPlan } from "./hops.js";
import { connection } from "../connection.js";
const nonGrainWater = waterPlanning === "mead";
let chillerType = params.has("waitingFeedback") ? "none" : "immersion";
let usePrechiller = chillerType !== "none";
let coolingReply;
let hopCoolingBasis = { chillerType, usePrechiller };
let waterTargets = waterPlanning === "target" ? { sulfate: 50 } : {};
const salt = "calcium_chloride_dihydrate";
const liters = {
  mash_water_volume: nonGrainWater ? 12 : 23,
  sparge_water_volume: nonGrainWater ? 8 : 15,
  sparge_water_reserve_volume: 2,
};
const kettleResidualFixture = params.has("kettleResidual");
const kettleScaleOutdated = params.has("kettleScaleOutdated");
let kettleResidual = kettleScaleOutdated ? 3 : null;
let waterRevision = 5;
let waterSalts = nonGrainWater ? undefined : { [salt]: { mash: { value: 1.15, unit: "g" } } };
let meadScale = 1;
const waterReplies = [];
const quotedSalts = new Map();
const scalingReplies = [];
window.scalingReplies = scalingReplies;
window.waterReplies = waterReplies;
export function waterBatch() {
  return {
    batch: {
      id: "batch-1",
      brew: { recipe_id: recipe.id, planned_at: date },
      ...(kettleScaleOutdated && { recipe_scale: 0.5 }),
      ...(nonGrainWater && { recipe_scale: meadScale }),
      ...(technologyInline && {
        clarifications: {
          chiller_type: chillerType,
          use_prechiller: usePrechiller,
          milling_indices: [0],
          grain_conditioning: { value: 2, unit: "%" },
        },
      }),
      ...(params.has("waitingFeedback") && { hop_plan: startHopPlan }),
      ...(kettleResidualFixture && {
        clarifications:
          kettleResidual === null
            ? {}
            : {
                expected_kettle_residual_volume: {
                  volume: { value: kettleResidual, unit: "l" },
                  temperature: { value: 20, unit: "C" },
                },
              },
      }),
      water_plan: {
        ...Object.fromEntries(
          Object.entries(liters).map(([field, value]) => [
            field,
            { volume: { value, unit: "l" }, temperature: { value: 20, unit: "C" } },
          ]),
        ),
        ...(waterSalts && { salt_additions: waterSalts }),
      },
    },
    revision: waterRevision,
    ...(kettleScaleOutdated && { scaling_outdated: true }),
    ...(kettleResidualFixture &&
      !kettleScaleOutdated && {
        fermenter_target_l: 25,
        planned_kettle_post_boil_l: 25 + (kettleResidual ?? 0),
      }),
    recipe_name: recipe.beerjson.name,
    recipe_revision: 1,
    ...(params.has("waitingFeedback") && {
      hop_plan_outdated:
        chillerType !== hopCoolingBasis.chillerType ||
        usePrechiller !== hopCoolingBasis.usePrechiller,
      preparation_tasks: usePrechiller
        ? [{ kind: "freeze_prechiller_ice", recipe_name: recipe.beerjson.name }]
        : [],
    }),
    effective_recipe: kettleScaleOutdated
      ? undefined
      : params.has("waitingFeedback")
        ? {
            ...recipe,
            beerjson: {
              ...recipe.beerjson,
              ingredients: { ...recipe.beerjson.ingredients, hop_additions: [rangeHop] },
            },
          }
        : recipe,
    water_targets: waterTargets,
    ...(nonGrainWater && { water_scaling_mode: "total" }),
    original_water_volumes: nonGrainWater ? { mash: 20, sparge: 0 } : { mash: 23, sparge: 15 },
    water_plan_status: waterSalts ? "accepted" : "manual",
    edit_form: {
      data: {
        ...liters,
        ...(kettleResidualFixture &&
          kettleResidual !== null && { expected_kettle_residual_volume: kettleResidual }),
        scale_recipe: kettleScaleOutdated || nonGrainWater,
        ...(params.has("spacingPh") && { mash_ph_lower: 5.2, mash_ph_upper: 5.6 }),
        ...(technologyInline && {
          mash_ph_lower: 5.25,
          mash_ph_upper: 5.65,
          mash_ph_lower_default: 5.2,
          mash_ph_upper_default: 5.6,
          chiller_type: chillerType,
          use_prechiller: usePrechiller,
        }),
      },
      schema: [
        ...Object.keys(liters).map((field, index) => ({
          name: field,
          label_key: `batch.fields.${
            nonGrainWater
              ? ["main_water_volume", "dilution_water_volume", "reserve_water_volume"][index]
              : field
          }`,
          required: true,
          selector: { number: { mode: "box", step: "any" } },
        })),
        ...(kettleResidualFixture
          ? [
              {
                name: "expected_kettle_residual_volume",
                label_key: "ui.planning.expected_kettle_residual_volume",
                selector: {
                  number: {
                    mode: "box",
                    min: 0,
                    step: "any",
                    unit_of_measurement: "l",
                    unit_label_key: "units.volume.l",
                  },
                },
              },
            ]
          : []),
        ...(!params.has("spacingNoScale")
          ? [
              {
                name: "scale_recipe",
                label_key: "ui.planning.scale_recipe",
                selector: { boolean: {} },
              },
            ]
          : []),
        ...(technologyInline
          ? [
              ...["lower", "upper"].map((side) => ({
                name: "mash_ph_" + side,
                label_key: "ui.planning.mash_ph_" + side,
                required: true,
                selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
              })),
              {
                name: "chiller_type",
                label_key: "batch.fields.chiller_type",
                selector: {
                  select: {
                    options: ["unspecified", "immersion", "counterflow", "plate", "none"].map(
                      (value) => ({
                        value,
                        label_key:
                          value === "unspecified"
                            ? "ui.planning.chiller_unspecified"
                            : `batch.chiller_types.${value}.title`,
                      }),
                    ),
                  },
                },
              },
              {
                name: "use_prechiller",
                label_key: "batch.fields.use_prechiller",
                selector: { boolean: {} },
              },
            ]
          : []),
        ...(params.has("spacingPh")
          ? ["lower", "upper"].map((side) => ({
              name: "mash_ph_" + side,
              label_key: "ui.planning.active_mash_ph_target",
              ...(side === "lower" && { helper_key: "ui.planning.volume_input_needed" }),
              selector: { number: { mode: "box", step: "any" } },
            }))
          : []),
      ],
    },
  };
}

window.setWaterTargets = (targets) => {
  waterTargets = targets;
  waterRevision++;
  connection.dispatchEvent(new Event("ready"));
};

export function installCoolingControls() {
  if (params.has("waitingFeedback")) {
    window.fixture.holdCooling = () => {
      coolingReply = Promise.withResolvers();
    };
    window.fixture.finishCooling = (holdNext = false) => {
      const completed = coolingReply;
      if (holdNext) window.fixture.holdCooling();
      completed.resolve();
    };
    window.fixture.confirmHopCoolingBasis = () => {
      hopCoolingBasis = { chillerType, usePrechiller };
    };
  }
}

export const waterHandlers = {
  "brewery/batches/preview_scaling"(msg) {
    if (nonGrainWater) {
      const { mash, sparge } = msg;
      const scale = (mash + sparge) / 20;
      return {
        recipe_revision: 1,
        recipe_scale: scale,
        volumes: { mash, sparge },
        original: recipe,
        effective: {
          ...recipe,
          beerjson: { ...recipe.beerjson, batch_size: { value: 20 * scale, unit: "l" } },
        },
      };
    }
    return new Promise((resolve) => {
      scalingReplies.push(() => {
        const scale = msg.volume / 23;
        resolve({
          recipe_revision: 1,
          recipe_scale: scale,
          volumes: { mash: msg.volume, sparge: 15 * scale },
          original: {
            ...recipe,
            beerjson: { ...recipe.beerjson, batch_size: { value: 20, unit: "l" } },
          },
          effective: {
            ...recipe,
            beerjson: { ...recipe.beerjson, batch_size: { value: 20 * scale, unit: "l" } },
          },
        });
      });
    });
  },
  "brewery/batches/preview_draft_water_plan"() {
    return new Promise((resolve, reject) => {
      waterReplies.push({
        resolve(confirmation, mass) {
          quotedSalts.set(
            confirmation,
            mass ? { [salt]: { mash: { value: mass, unit: "g" } } } : {},
          );
          resolve({
            confirmation,
            doses_g_l: {},
            mash: {
              masses_g: mass ? { [salt]: mass } : {},
              concentrations_mg_l: { sulfate: 0 },
              deviations_mg_l: { sulfate: -50 },
            },
            sparge: null,
          });
        },
        reject: () => reject({ code: "unauthorized" }),
      });
    });
  },
  "brewery/batches/set_water_volumes"(msg) {
    if (msg.mineralization === null) waterSalts = undefined;
    else if (msg.mineralization) {
      waterSalts = quotedSalts.get(msg.mineralization.confirmation);
      if (!waterSalts) throw new Error("Unrecognized water confirmation");
    }
    if (Object.hasOwn(msg, "expected_kettle_residual_volume"))
      kettleResidual = msg.expected_kettle_residual_volume;
    for (const field of Object.keys(liters)) liters[field] = msg[field];
    if (nonGrainWater) meadScale = msg.recipe_scale;
    waterRevision++;
    return waterBatch();
  },
  async "brewery/batches/patch_cooling"(msg) {
    if (!params.has("waitingFeedback") || msg.expected_revision !== waterRevision)
      throw { code: "planning_conflict" };
    if (coolingReply) {
      const reply = coolingReply;
      await reply.promise;
      if (coolingReply === reply) coolingReply = undefined;
    }
    if (Object.hasOwn(msg.changes, "chiller_type")) chillerType = msg.changes.chiller_type;
    if (Object.hasOwn(msg.changes, "use_prechiller")) usePrechiller = msg.changes.use_prechiller;
    if (chillerType === "none") usePrechiller = false;
    return { revision: ++waterRevision, batch: { id: msg.batch_id } };
  },
  "brewery/batches/preview_grain"() {
    if (technologyInline)
      return {
        options: [
          { index: 0, name: "Weyermann Pale Ale", mass: { value: 5.364, unit: "kg" } },
          { index: 1, name: "Caramel Pils", mass: { value: 0.486, unit: "kg" } },
        ],
        grain: {
          has_grain: true,
          requires_milling: true,
          total_mass: { value: 5.85, unit: "kg" },
          milling_mass: { value: 5.364, unit: "kg" },
          conditioning: {
            percentage: { value: 2, unit: "%" },
            water_mass: { value: 107.28, unit: "g" },
          },
        },
      };
    return { options: [], grain: { has_grain: false } };
  },
};
