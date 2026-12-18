import "./modules.js";
import "./card/brewery-card.js";
const params = new URLSearchParams(location.search);
const language = params.get("lang") || "en";
document.documentElement.lang = language;
document.documentElement.style.fontSize = params.has("large") ? "200%" : "";
document.body.classList.toggle("dark", params.has("dark"));
const brew = params.has("brew");
const batchStatus = params.get("batch") ?? "active";
const date = "2026-10-25T02:00:00Z";
const recipe = {
  id: "stout",
  target_ions: { unit: "mg/l", values: { calcium: 55 } },
  beerjson: {
    name: "Dry stout",
    ingredients: {
      fermentable_additions: [
        { name: "Pale malt", type: "grain", amount: { value: 3.8, unit: "kg" } },
      ],
    },
  },
};
const process = await fetch("./process.json").then((response) => response.json());
const locale = await fetch(`./locales/${language}.json`).then((response) => response.json());
const activeStages = process.stages.filter(({ commands }) => commands?.some(({ to }) => to));
const numberField = {
  name: "value",
  label_key: "brew.journal.fields.volume",
  selector: { number: { mode: "box", step: "any" } },
};
const longIngredient = "Hallertauer Mittelfrüh (whole cone, late-kettle addition) "
  .repeat(2)
  .trim();

const spargeReference = { value: 20, unit: "C" };
const volumeField = {
  ...numberField,
  name: "volume",
  selector: { number: { mode: "box", step: "any", unit_of_measurement: "l" } },
};
const temperatureField = {
  name: "temperature",
  label_key: "brew.journal.fields.temperature",
  selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
};
const kettleProjections = {
  fresh: { volume_l: 25, density_sg: 1.0525 },
  missing: { volume_l: null, density_sg: null },
  estimated: { volume_estimated: true },
  stale: { density_stale: true },
  invalidDensity: { density_sg: null },
  noTarget: { target_sg: null, volume_l: null, density_sg: null },
  atTarget: { density_sg: 1.05, volume_l: null },
  belowTarget: { density_sg: 1.045 },
};

function snapshot(stage, finalPortion = false) {
  const commands = [
    ...activeStages.find(({ name }) => name === stage).commands,
    ...process.common_commands,
  ].map(({ name, type, to, parameters }) =>
    to
      ? { kind: "transition", name, to, blocking_actions: [] }
      : {
          kind: "action",
          name,
          action_type: type,
          form: { schema: [], data: {} },
          timing: [],
          hints: [],
          parameters:
            name === "add_sparge_water"
              ? {
                  volume: {
                    volume: { value: finalPortion ? 0.9038775138 : 2, unit: "l" },
                    temperature: { value: 80, unit: "C" },
                  },
                }
              : { ...parameters },
        },
  );
  return {
    batch_id: "batch-1",
    revision: 5,
    stage,
    stage_started_at: date,
    started_at: date,
    observed_at: date,
    time_zone: "Europe/Riga",
    sparge: finalPortion ? { added_l: 17.52, planned_l: 18.4, remaining_l: 0.88 } : null,
    transferred_l: null,
    residual_l: null,
    journal: [],
    commands: params.has("noCancel") ? commands.filter(({ to }) => to !== "cancelled") : commands,
  };
}
let state = snapshot("lautering");
if (batchStatus === "completed") state = { ...state, stage: "completed", commands: [] };
let publish;
window.fixture = {
  stages: activeStages.map(({ name }) => name),
  setStage(stage) {
    state = { ...snapshot(stage), revision: state.revision + 1 };
    publish(state);
  },
  setActionDetails(stage, scenario = "fresh") {
    const next = snapshot(stage);
    if (stage === "preparation") next.stage_program = { mash_water: { value: 21, unit: "l" } };
    if (scenario === "mashWater") {
      next.stage_program = { mash_water: { value: 40, unit: "l" } };
      if (stage === "mashing") next.stage_program.mash_water_source = "plan";
    }
    for (const command of next.commands) {
      switch (command.name) {
        case "measure_pre_boil_sample":
          if (scenario === "sampleAvailable") {
            command.form.schema = [
              {
                name: "refractometer",
                label_key: "instruments.refractometer_brix_atc_32.title",
                helper_key: "instruments.refractometer_brix_atc_32.description",
                selector: { number: { mode: "box", step: "any", unit_of_measurement: "brix" } },
              },
            ];
            break;
          }
        case "measure_end_sample":
        case "measure_sample":
          command.parameters.unavailable_reason = "no_sample_instruments";
          break;
        case "confirm_mash_water":
          if (scenario === "mashWater") {
            command.form = {
              schema: [
                { ...volumeField, required: true },
                { ...temperatureField, required: true },
              ],
              data: { volume: 40, temperature: 20 },
            };
          }
          break;
        case "observe_wort":
          command.form.schema = [numberField];
          break;
        case "measure_end_volume":
          command.form.schema = [numberField];
          command.hints = [
            {
              key: "ingredient_amount",
              args: { name: longIngredient, amount: { value: 17, unit: "g" } },
            },
            { key: "total_mass", args: { mass: { value: 3.8, unit: "kg" } } },
          ];
          command.timing = [
            {
              recipe_addition_index: null,
              due_at: date,
              timing: { relative_to: "stage_end", offset: { value: -123.01, unit: "min" } },
            },
          ];
          break;
        case "add_top_up_water":
          command.parameters = {
            default_temperature: spargeReference,
            kettle: {
              volume_l: 25,
              density_sg: 1.06,
              target_sg: 1.05,
              volume_estimated: false,
              density_stale: false,
              ...kettleProjections[scenario],
            },
            ...(scenario === "fresh" && {
              recommended_top_up_volume: {
                volume: { value: 1.25, unit: "l" },
                temperature: spargeReference,
              },
            }),
            ...(scenario === "invalidDensity" && {
              density_unavailable: "temperature_outside_correction",
            }),
          };
          command.form = {
            schema: [volumeField, temperatureField],
            data: scenario === "fresh" ? { volume: 1.25, temperature: 20 } : { temperature: 20 },
          };
          break;
      }
    }
    if (scenario === "legacyDensityUnavailable") {
      next.commands.push({
        kind: "action",
        name: "measure_density",
        action_type: "measurement",
        parameters: { metric: "density", unavailable_reason: "no_density_instruments" },
        form: { schema: [], data: {} },
        timing: [],
        hints: [],
      });
    }
    state = { ...next, revision: state.revision + 1 };
    publish(state);
  },
  message(key) {
    return key.split(".").reduce((value, part) => value[part], locale);
  },
  setLastSpargePortion() {
    state = { ...snapshot("lautering", true), revision: state.revision + 1 };
    publish(state);
    return state.revision;
  },
  label(stage, command) {
    return (
      locale.process.stages[stage]?.commands?.[command]?.title ??
      locale.process.common_commands[command]?.title
    );
  },
  transition(stage) {
    return activeStages.find(({ name }) => name === stage).commands.find(({ to }) => to).name;
  },
};
const calls = [];
window.calls = calls;
const connection = Object.assign(new EventTarget(), {
  connected: true,
  subscribeMessage: async (cb, msg) => {
    if (msg.type === "brewery/brews/subscribe") {
      publish = cb;
      cb(state);
    }
    return async () => {};
  },
});
const callWS = async (msg) => {
  calls.push(msg);
  switch (msg.type) {
    case "brewery/recipes/list":
      return brew ? [] : [{ id: "stout", name: "Dry stout", revision: 1, glass: "pint" }];
    case "brewery/batches/list":
      return brew || params.has("batch")
        ? [
            {
              batch_id: "batch-1",
              recipe_id: "stout",
              recipe_name: "Dry stout",
              planned_at: date,
              status: batchStatus,
              revision: 5,
            },
          ]
        : [];
    case "brewery/batches/get":
      return {
        batch: {
          id: "batch-1",
          brew:
            batchStatus === "planned"
              ? { recipe_id: recipe.id, planned_at: date }
              : {
                  recipe,
                  planned_at: date,
                  started_at: date,
                  journal:
                    batchStatus === "cancelled"
                      ? [
                          ...(params.has("preparedFermentation")
                            ? [{ type: "transfer", fermentation_batch_id: "synthetic-request" }]
                            : []),
                          { type: "transition", to: "cancelled", occurred_at: date },
                        ]
                      : [],
                },
        },
        revision: 5,
        recipe_name: recipe.beerjson.name,
        completed_brew: batchStatus === "completed",
        ...(batchStatus === "planned" && {
          edit_form: {
            schema: [
              {
                name: "planned_at",
                label_key: "brew.fields.planned_at",
                selector: { datetime: {} },
              },
            ],
            data: { planned_at: "2026-10-25T02:00:00" },
          },
          start_form: { schema: [], data: {} },
        }),
      };
    case "brewery/brews/get":
      return state;
    case "brewery/brews/report": {
      const unknownExtract = {
        density: null,
        mass_kg: null,
        potential_kg: null,
        efficiency_pct: null,
      };
      return {
        batch_id: state.batch_id,
        revision: state.revision,
        stage: state.stage,
        elapsed_seconds: 0,
        stages: [],
        cooling: [],
        ph: [],
        density: [],
        additions: [],
        boil_conditions: [],
        wcf: [],
        conclusion_issues: [],
        volumes: {},
        extract: {
          boil_start: unknownExtract,
          boil_end: unknownExtract,
          fermenters_estimate: unknownExtract,
        },
      };
    }
    case "brewery/brews/execute":
      return new Promise((resolve) => {
        window.fixture.settle = () => resolve({ outcome: "applied", state });
      });
    case "brewery/recipes/get":
      return { recipe, revision: 1, water: { targets: { calcium: 55 }, author: [], catalog: [] } };
    case "brewery/batches/export":
    case "brewery/recipes/export":
      return new Promise((resolve, reject) => {
        window.refuse = () => reject({ code: "unauthorized" });
        window.accept = () => resolve({ name: "Dry stout", document: "{}" });
      });
    case "config/entity_registry/list":
      return [];
    default:
      throw Error(msg.type);
  }
};
const el = document.createElement("brewery-card");
el.setConfig({});
el.layout = "panel";
el.preview = false;
el.hass = {
  callWS,
  connection,
  language,
  user: { is_admin: !params.has("viewer") },
  config: { time_zone: "Europe/Riga" },
  themes: { darkMode: params.has("dark") },
};
document.querySelector("main").append(el);
el.addEventListener("show-dialog", async ({ detail }) => {
  await detail.dialogImport();
  const dialog = document.createElement(detail.dialogTag);
  dialog.params = detail.dialogParams;
  document.body.append(dialog);
});
