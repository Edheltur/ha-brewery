import {
  params,
  scene,
  language,
  buttonStyles,
  batchStatus,
  date,
  exportDates,
  regionalClock,
  timeZone,
  startedAt,
  endedAt,
  precisionSummary,
  numberField,
  volumeField,
  hopReport,
  nonGrainReport,
  brewHopRefinement,
  blockerScenario,
} from "./scenario.js";
import { preparationProgram } from "./preparation.js";
import { activeMetrics } from "./active-metrics.js";
import { recipe } from "./recipes.js";
import { startHop, startHopPlan } from "./hops.js";
export let startedHopBatch;
const process = await fetch("./process.json").then((response) => response.json());
const locale = await fetch(`./locales/${language}.json`).then((response) => response.json());
const activeStages = process.stages.filter(({ commands }) => commands?.some(({ to }) => to));
const longIngredient = "Hallertauer Mittelfrüh (whole cone, late-kettle addition) "
  .repeat(2)
  .trim();

const spargeReference = { value: 20, unit: "C" };
const temperatureField = {
  name: "temperature",
  label_key: "brew.journal.fields.temperature",
  selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
};
const kettleProjections = {
  fresh: { volume_l: 25, density_sg: 1.0525 },
  missing: { volume_l: null, density_sg: null },
  zeroVolume: { volume_l: 0, density_sg: null },
  estimated: { volume_estimated: true },
  stale: { density_stale: true },
  invalidDensity: { density_sg: null },
  noTarget: { target_sg: null, volume_l: null, density_sg: null },
  atTarget: { density_sg: 1.05, volume_l: 20 },
  outOfRange: { density_sg: 1.005, volume_l: 20 },
  belowStep: { volume_l: 20, density_sg: 1.05012 },
  belowTarget: { density_sg: 1.045 },
  newerGravity: { density_sg: 1.047 },
};

function snapshot(stage, finalPortion = false) {
  const commands = [
    ...activeStages.find(({ name }) => name === stage).commands,
    ...process.common_commands,
  ].map(({ name, type, to, parameters, hints }) =>
    to
      ? { kind: "transition", name, to, blocking_actions: [] }
      : {
          kind: "action",
          name,
          action_type: type,
          form: { schema: [], data: {} },
          timing: [],
          hints: (hints ?? [])
            .filter(({ type, args }) => type === "text" && !Object.keys(args).length)
            .map(({ key }) => ({ key, args: {} })),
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
    stage_started_at: startedAt,
    started_at: startedAt,
    observed_at: exportDates ? endedAt : date,
    time_zone: timeZone,
    sparge: finalPortion ? { added_l: 17.52, planned_l: 18.4, remaining_l: 0.88 } : null,
    transferred_l: null,
    residual_l: null,
    journal: [],
    commands: params.has("noCancel") ? commands.filter(({ to }) => to !== "cancelled") : commands,
  };
}
function afterStart(seconds) {
  return new Date(Date.parse(date) + seconds * 1000).toISOString();
}

function additionProjection(stage) {
  function row(kind, index, number, name, value, unit, start, end, extra = {}) {
    return {
      kind,
      index,
      number,
      name,
      amount: { value, unit },
      command: { hop: "add_hop", malt: "add_malt", miscellaneous: "add_spice" }[kind],
      phase: stage === "mashing" ? "mash" : stage,
      from_start_seconds: start,
      to_end_seconds: end,
      ...(stage === "boil" && start !== null && { planned_due_at: afterStart(start) }),
      temperature: null,
      step: null,
      step_offset_seconds: null,
      ...extra,
    };
  }
  switch (stage) {
    case "boil":
      if (startedHopBatch) {
        const batch = startedHopBatch.batch;
        return batch.brew.recipe.beerjson.ingredients.hop_additions.map((hop, index) => {
          const dose =
            batch.hop_plan_at_start === "plan"
              ? batch.hop_plan.additions.find(
                  ({ recipe_addition_index }) => recipe_addition_index === index,
                )
              : undefined;
          return row(
            "hop",
            index,
            index + 1,
            hop.name,
            dose?.grams ?? hop.amount.value,
            "g",
            0,
            3600,
          );
        });
      }
      return [
        row("hop", 2, 1, "Northern Brewer · " + longIngredient, 22.5, "g", 900, 3600),
        row("hop", 0, 2, "Cascade", 15, "g", 2700, 1800),
        row("hop", 4, 3, "Cascade", 35, "g", 4200, 300),
        row("miscellaneous", 1, 4, "Whirlfloc", 1, "unit", 4230, 270),
        row("hop", 5, 5, "Unscheduled hop", 123456789012345.6, "g", null, null),
      ];
    case "mashing":
      return [
        row("malt", 2, 1, "Delayed malt", 0.7, "kg", 600, null),
        row("hop", 3, 2, "Delayed hop", 5, "g", null, null, { step: 2, step_offset_seconds: 900 }),
        row("miscellaneous", 2, 3, "Spice", 2, "ml", 1200, null),
      ];
    case "cooling":
      return [
        row("hop", 6, 1, "Whirlpool hop", 33, "g", 0, null, {
          temperature: { value: 80, unit: "C" },
        }),
        row("miscellaneous", 3, 2, "Orange peel", 8, "g", 0, null),
      ];
    default:
      return [];
  }
}

const spargeProgressScenario = params.has("spargeProgress");
const sparge = (added_l) => ({ added_l, planned_l: 15, remaining_l: 15 - added_l });
const measurementStates = params.has("measurements")
  ? await fetch("./measurement-states.json").then((response) => {
      if (!response.ok)
        throw Error(`Failed to load measurement-states.json: HTTP ${response.status}`);
      return response.json();
    })
  : undefined;
const measurementStage =
  params.get("measurementStage") ?? (params.has("heatMeasurements") ? "heatCooling" : "boil");
if (scene && measurementStates && !measurementStates[measurementStage])
  throw Error(`Missing fixture stage in measurement-states.json: ${measurementStage}`);
let state = measurementStates?.[measurementStage] ?? snapshot("lautering");
if (params.has("brewPreparation")) {
  state = { ...snapshot("preparation"), stage_program: preparationProgram };
}
if (params.has("brewHeaderNotes")) {
  const note = "Check the kettle.";
  const text = params.get("brewHeaderNotes") === "long" ? Array(32).fill(note).join("\n\n") : note;
  state.recipe_notes = {
    scale: "original",
    groups: [{ key: "general", notes: [{ kind: "notes", text }] }],
  };
}
if (params.has("mashHeating")) {
  const { stage, stage_program } = activeMetrics.mashHeating;
  state = { ...snapshot(stage), stage_program };
}
if (spargeProgressScenario) state.sparge = sparge(2);
if (params.has("spacingJournal")) {
  const common = { stage: state.stage, occurred_at: date };
  const brix = { value: 13.987654321098764, unit: "brix" };
  const fact = (entry, form = { schema: [], data: {} }) => ({
    entry: { ...common, ...entry },
    can_delete: true,
    form,
  });
  const density = fact(
    {
      id: "legacy-density",
      type: "measurement",
      metric: "density",
      instrument: "kegland_kl25072",
      value: brix,
      temperature: { value: 29, unit: "C" },
    },
    { schema: [numberField], data: { value: brix.value } },
  );
  density.density = { reason_key: "ui.density.temperature_outside_correction" };
  const sample = fact({
    id: "sample",
    type: "sample",
    refractometer: { instrument: "kegland_kl25072", value: brix },
  });
  sample.density = { sg: 1.056 };
  state.journal = [
    {
      stage: state.stage,
      entered_at: date,
      entries: [
        density,
        fact({
          id: "legacy-ph",
          type: "measurement",
          metric: "ph",
          value: { value: 5.43, unit: "pH" },
        }),
        fact({
          id: "volume",
          type: "measurement",
          metric: "volume",
          value: { volume: { value: 29.5, unit: "l" }, temperature: { value: 100, unit: "C" } },
        }),
        sample,
      ],
    },
  ];
}

if (batchStatus === "completed") state = { ...state, stage: "completed", commands: [] };
if (nonGrainReport === "split") {
  state = {
    ...state,
    journal: [
      {
        stage: "prepare_in_fermenter",
        entered_at: state.started_at,
        duration_seconds: 120,
        entries: ["portion-a", "portion-b"].map((portion) => ({
          entry: {
            id: "anchor-" + portion,
            type: "fermenter_preparation",
            stage: "prepare_in_fermenter",
            portion_id: portion,
            name: "A",
            occurred_at: state.started_at,
            yeast_index: 0,
          },
          can_delete: false,
          form: { schema: [], data: {} },
        })),
      },
    ],
  };
}
// The optional reference profile uses the owner's measured-wort example.
const hopReference = brewHopRefinement && params.has("hopReference");
const brewHopBasis = {
  post_boil_l: hopReference ? 25.5 : 28,
  volume_source: "balance",
  post_boil_sg: hopReference ? 1.0779 : 1.047,
  density_source: "balance",
  post_boil_ph: hopReference ? 5.3 : 5.2,
  ph_source: "sample",
};
if (brewHopRefinement) {
  state = {
    ...snapshot("pre_boil"),
    hop_refinement: {
      basis: brewHopBasis,
      target_ibu_42: hopReference ? 17.8 : 26.1,
      current: { status: "available", ibu_42: hopReference ? 17.6 : 25.3 },
      rows: [
        {
          index: 0,
          name: hopReference
            ? "Magnum"
            : "Northern Brewer Cascade with a long cultivar designation",
          grams: hopReference ? 20.3 : 31.5,
          timing: { use: "add_to_boil", time: { value: 60, unit: "min" } },
        },
        {
          index: 1,
          name: hopReference ? "East Kent Golding" : "Saaz",
          grams: hopReference ? 15 : 12.34,
          timing: { use: "add_to_boil", time: { value: 10, unit: "min" } },
        },
      ],
    },
  };
  const sample = state.commands.find(({ name }) => name === "measure_sample");
  sample.form.schema = [
    {
      name: "refractometer",
      label_key: "instruments.refractometer_brix_atc_32.title",
      selector: { number: { mode: "box", step: "any", unit_of_measurement: "brix" } },
    },
  ];
}
export const hopRefinementReport = hopReport && params.has("hopRefinementReport");
export const reportHopName = "Northern Brewer Cascade with a long cultivar designation";
const reportHopAdditions = [
  {
    id: "hop-zero",
    type: "ingredient_added",
    stage: "boil",
    occurred_at: date,
    ingredient_kind: "hop",
    recipe_addition_index: 0,
    amount: precisionSummary ? { value: 0.031549, unit: "kg" } : { value: 0, unit: "g" },
  },
];
let reportHopCalculated = params.has("hopCalendar");
let reportObservedAt = regionalClock ? "2026-12-29T19:07:45Z" : date;
let holdCalendarRead = false;
let reportFermenters = [
  { id: "first", name: "Cornelius A", today_ibu: 28.1, in_30_days_ibu: 24.7 },
  { id: "second", name: "Cornelius B", today_ibu: 22.8 },
  { id: "legacy", name: "Legacy" },
];

if (hopReport) {
  recipe.beerjson.ibu_estimate = { value: { unit: "IBUs", value: 24.94 } };
  recipe.beerjson.ingredients.hop_additions = [
    {
      name: reportHopName,
      alpha_acid: { value: 9.1, unit: "%" },
      amount: precisionSummary ? { value: 0.031549, unit: "kg" } : { value: 31.5, unit: "g" },
      timing: { use: "add_to_boil", time: { value: 60, unit: "min" } },
    },
    {
      name: "Saaz",
      alpha_acid: { value: 4, unit: "%" },
      amount: { value: 12, unit: "g" },
      timing: { use: "add_to_boil", time: { value: 10, unit: "min" } },
    },
  ];
}

let publish;
let rejectHopRead = false;
let noHopProposal = false;
let hopForecasts;
function readBrewState(batchId) {
  return hopReport ? { ...state, batch_id: batchId } : state;
}

export function subscribeBrew(cb, batchId) {
  publish = cb;
  cb(readBrewState(batchId));
}
export function setHopForecasts(forecasts) {
  hopForecasts = forecasts;
}
export const brewControls = {
  hopContext(change, bump = false) {
    state = {
      ...state,
      ...change,
      revision: state.revision + Number(bump),
    };
    publish(state);
  },
  hopSnapshot: () => structuredClone(state),
  failHopRead() {
    rejectHopRead = true;
  },
  noHopProposal(value) {
    noHopProposal = value;
  },
  holdCalendarReport(observedAt, rows) {
    reportObservedAt = observedAt;
    reportFermenters = rows;
    holdCalendarRead = true;
    delete this.releaseCalendarReport;
    this.reconnect();
  },
  refreshFermenters(rows) {
    reportFermenters = rows;
    state = { ...state, revision: state.revision + 1 };
    publish(state);
  },
  readTransferCards() {
    return state;
  },
  setTransferCards(phase) {
    const next = snapshot("transfer");
    const first = {
      entry: {
        id: "transfer-main",
        type: "transfer",
        occurred_at: date,
        name: "Cornelius — Ферментер с длинным названием",
        volume: { volume: { value: 14.25, unit: "l" }, temperature: { value: 20, unit: "C" } },
        yeast_index: 0,
        yeast_occurred_at: afterStart(420),
        fermentation_batch_id: "missing-batch",
        fermentation_entry_id: "missing-entry",
      },
      yeast_name: "US-05",
      can_delete: true,
    };
    const second = {
      entry: {
        id: "transfer-split",
        type: "transfer",
        occurred_at: afterStart(120),
        name: "Split",
        measured_volume: { value: 6, unit: "l" },
        ...(phase === "two" && { temperature: { value: 20, unit: "C" } }),
        yeast_index: null,
      },
      can_delete: true,
    };
    const sample = {
      entry: {
        id: "og-sample",
        type: "sample",
        occurred_at: afterStart(90),
        checkpoint: "end",
        hydrometer: {
          instrument: "hydrometer_sg_20c",
          value: { value: 1.055123456789, unit: "sg" },
          temperature: { value: phase === "partial" ? 30.125 : 20, unit: "C" },
        },
        ...(phase !== "one" && {
          refractometer: {
            instrument: "kegland_kl25072",
            value: { value: 18.1234567890123, unit: "brix" },
          },
        }),
        ...(phase !== "one" && { ph: { instrument: "ph818", value: { value: 5.32, unit: "pH" } } }),
      },
      density:
        phase === "partial"
          ? { reason_key: "ui.density.temperature_outside_correction" }
          : { sg: 1.055 },
      can_delete: true,
    };
    const entries = phase === "empty" ? [] : [first, sample];
    if (phase === "partial" || phase === "two") entries.push(second);
    next.journal = [{ stage: "transfer", entries }];
    next.planned_transfer_l = 20;
    next.transferred_l = phase === "one" ? 14.25 : phase === "two" ? 20.25 : null;
    next.residual_l = phase === "one" ? 0 : null;
    next.commands.find(({ name }) => name === "finish_brew").blocking_actions =
      phase === "empty"
        ? ["record_transfer", "record_transfer_yeast"]
        : phase === "one"
          ? []
          : ["record_transfer_yeast"];
    if (params.has("transferWrites")) {
      delete first.yeast_name;
      delete first.entry.yeast_occurred_at;
      first.entry.yeast_index = null;
      next.journal[0].entries = [first];
      next.commands.find(({ name }) => name === "record_transfer").form = {
        schema: [
          {
            name: "name",
            label_key: "brew.journal.fields.name",
            required: true,
            selector: { text: {} },
          },
          volumeField,
          temperatureField,
          {
            name: "yeast_index",
            label_key: "brew.journal.fields.yeast_index",
            selector: {
              select: {
                options: [
                  { value: "none", label_key: "brew.journal.fields.yeast_unpitched" },
                  { value: "0", label: "US-05" },
                ],
              },
            },
          },
        ],
        data: { yeast_index: "none" },
        rows: [["volume", "temperature"]],
      };
      updateTransferCommands(next);
    }
    state = { ...next, revision: state.revision + 1 };
    publish(state);
  },
  setBlockers(blocking_actions, deliver = true) {
    const next = snapshot("transfer");
    next.commands.find(({ name }) => name === "finish_brew").blocking_actions = blocking_actions;
    if (
      blocking_actions.includes("record_transfer_yeast") &&
      !blocking_actions.includes("record_transfer")
    )
      next.journal = [
        {
          stage: "transfer",
          entries: [
            {
              entry: { id: "transfer-1", type: "transfer", occurred_at: date, yeast_index: null },
              can_delete: true,
            },
          ],
        },
      ];
    state = { ...next, revision: state.revision + 1 };
    if (deliver) publish(state);
    return state.revision;
  },
  stages: activeStages.map(({ name }) => name),
  setActiveMetrics(name) {
    const metrics = activeMetrics[name];
    const next = snapshot(metrics.stage === "heating" ? "mash_water_heating" : metrics.stage);
    const { entries, ...projection } = metrics;
    state = {
      ...next,
      ...projection,
      revision: state.revision + 1,
      ...(entries && {
        journal: [
          {
            stage: metrics.stage,
            entered_at: startedAt,
            entries: entries.map((row, index) => ({
              ...row,
              entry: { ...row.entry, occurred_at: afterStart(-120 + index * 30) },
            })),
          },
        ],
      }),
    };
    publish(state);
  },
  setMeasurementStage(stage) {
    state = measurementStates[stage];
    publish(state);
  },
  setCooling({ kettle = false, readings = true } = {}) {
    state = {
      ...snapshot("cooling"),
      revision: state.revision + 1,
      observed_at: afterStart(300),
      ...(kettle && { kettle_cooling: true }),
      cooling: readings
        ? [92, 75, 58, 44, 32].map((temperature_c, index) => ({
            occurred_at: afterStart(index * 60),
            temperature_c,
          }))
        : [],
    };
    publish(state);
  },
  setStage(stage) {
    state = { ...snapshot(stage), revision: state.revision + 1 };
    publish(state);
    return state.revision;
  },
  setAdditions(stage, pitched = false, linkedDevice = false) {
    const next = snapshot(stage);
    next.additions = additionProjection(stage);
    for (const command of next.commands) {
      command.timing = next.additions
        .filter((row) => row.command === command.name)
        .map((row) => ({
          recipe_addition_index: row.index,
          due_at: row.from_start_seconds === null ? null : afterStart(row.from_start_seconds),
        }));
      if (command.name === "record_transfer_yeast")
        command.parameters = { yeast_choices: ["US-05"] };
    }
    if (stage === "transfer") {
      next.journal = [
        {
          stage,
          entries: [
            {
              entry: {
                type: "transfer",
                id: "transfer-1",
                occurred_at: date,
                yeast_index: pitched ? 0 : null,
                ...(buttonStyles && {
                  name: "Fermenter",
                  ...(linkedDevice && {
                    fermentation_batch_id: "fixture-fermentation",
                    fermentation_device_id: "fixture-device",
                  }),
                }),
                ...(pitched && { yeast_occurred_at: afterStart(420) }),
              },
              ...(pitched && { yeast_name: "US-05" }),
              can_delete: true,
            },
          ],
        },
      ];
    }
    state = { ...next, revision: state.revision + 1 };
    publish(state);
    return state.revision;
  },
  advanceBrew(seconds) {
    state = { ...state, observed_at: afterStart(seconds) };
    publish(state);
  },
  setActionDetails(stage, scenario = "fresh") {
    const next = snapshot(stage);
    if (stage === "preparation") next.stage_program = { mash_water: { value: 21, unit: "l" } };
    if (scenario === "mashWater" || scenario === "recordedMashWater") {
      const recorded = scenario === "recordedMashWater";
      next.stage_program = { mash_water: { value: recorded ? 38 : 40, unit: "l" } };
      if (stage === "mashing") {
        next.stage_program.mash_water_source = recorded ? "recorded" : "plan";
        next.stage_program.mash = {
          seconds: 3600,
          rests: [
            { name: "Saccharification", seconds: 3600, temperature: { value: 66, unit: "C" } },
          ],
        };
      }
    }
    if (scenario === "spacingProgram") {
      next.stage_program = {
        mash_water: { value: 21, unit: "l" },
        mash_water_source: "plan",
        mash: {
          seconds: 3600,
          rests: [
            { name: "Saccharification", seconds: 3600, temperature: { value: 66, unit: "C" } },
          ],
        },
      };
    }
    for (const command of next.commands) {
      switch (command.name) {
        case "measure_start_volume":
          if (scenario === "legacyHints") command.hints = [];
          break;
        case "measure_pre_boil_sample":
          if (scenario === "legacyHints") command.hints = [];
          if (scenario === "sampleAvailable" || scenario === "legacyHints") {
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
          if (scenario === "sampleVariantAvailable") {
            command.form.schema = [numberField];
            command.hints = [{ key: "total_mass", args: { mass: { value: 3.8, unit: "kg" } } }];
            break;
          }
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
                volume: { value: 1.3, unit: "l" },
                temperature: spargeReference,
              },
            }),
            ...(scenario === "belowStep" && {
              top_up_below_step: {
                volume: { value: 0.0482902103513, unit: "l" },
                temperature: spargeReference,
              },
              close_to_target: true,
              correction_final_volume_l: 20.048276390811,
            }),
            ...(scenario === "atTarget" && { close_to_target: true }),
            reason: {
              missing: "missing_dilution_inputs",
              zeroVolume: "missing_dilution_inputs",
              estimated: "missing_dilution_inputs",
              stale: "missing_dilution_inputs",
              invalidDensity: "missing_dilution_inputs",
              noTarget: "missing_dilution_target",
              atTarget: "dilution_not_needed",
              outOfRange: "density_correction_out_of_range",
              belowTarget: "dilution_not_needed",
              newerGravity: "dilution_not_needed",
            }[scenario],
            ...(["belowTarget", "newerGravity"].includes(scenario) && { can_raise_gravity: true }),
            ...(params.has("gravityPortions") && {
              portion_offers: {
                a: { label: "A", can_raise_gravity: true },
                b: {
                  label:
                    language === "ru"
                      ? "Вторая порция для отдельного брожения"
                      : "Second portion for separate fermentation",
                  can_raise_gravity: true,
                },
                c: { label: "C", reason: "missing_dilution_inputs" },
              },
            }),
            ...(scenario === "invalidDensity" && {
              density_unavailable: "temperature_outside_correction",
            }),
          };
          command.form = {
            schema: [volumeField, temperatureField],
            data: scenario === "fresh" ? { volume: 1.3, temperature: 20 } : { temperature: 20 },
          };
          break;
      }
    }
    if (["boilPending", "boilHalf", "boilClose", "boilDown"].includes(scenario)) {
      if (scenario === "boilPending") {
        const at = (hours, minutes) =>
          new Date(Date.UTC(2026, 9, 25, hours, minutes)).toISOString();
        const kettleStart = at(20, 25);
        const due = at(21, 15);
        next.stage_started_at = kettleStart;
        next.observed_at = kettleStart;
        next.time_zone = "UTC";
        next.chiller_schedule = { elapsed_seconds: 3000, due_at: due };
        next.additions = [
          ["hop", "add_hop", 0, "Magnum", 20.6, 0, kettleStart],
          ["fermentable", "add_fermentable", 0, "Lactose", 625, 3000, due],
          ["hop", "add_hop", 1, "East Kent Golding", 15, 3000, due],
        ].map(([kind, command, index, name, value, elapsed, planned_due_at], order) => ({
          kind,
          command,
          index,
          name,
          number: order + 1,
          amount: { value, unit: "g" },
          phase: "boil",
          temperature: null,
          step: null,
          step_offset_seconds: null,
          from_start_seconds: elapsed,
          to_end_seconds: 3600 - elapsed,
          planned_due_at,
        }));
        for (const command of next.commands) {
          command.timing = next.additions
            .filter((row) => row.command === command.name)
            .map((row) => ({ recipe_addition_index: row.index, due_at: row.planned_due_at }));
        }
      }
      const topUp = next.commands.find(({ name }) => name === "add_top_up_water");
      Object.assign(topUp.parameters, {
        boil_correction: true,
        kettle: {
          volume_l: scenario === "boilPending" || scenario === "boilDown" ? 32.6 : 30.2425,
          density_sg: { boilPending: 1.055, boilHalf: 1.055, boilClose: 1.072, boilDown: 1.065 }[
            scenario
          ],
          density_stale: scenario === "boilHalf",
          target_sg: 1.072,
          planned_volume_l: 30.17,
          volume_at_100_c_l:
            scenario === "boilPending" || scenario === "boilDown"
              ? 33.955527035205236
              : 31.50000080865627,
          planned_volume_at_100_c_l: 31.424486216323377,
          volume_estimated: scenario === "boilHalf",
        },
        ...(scenario === "boilPending" && { reason: "boil_correction_pending_additions" }),
        ...(scenario === "boilHalf" && {
          reason: "missing_dilution_inputs",
          missing_reading: "gravity",
        }),
        ...(scenario === "boilClose" && { close_to_target: true }),
        ...(scenario === "boilDown" && {
          boil_down: {
            target_l: 29.17,
            evaporate_l: 3.43,
            target_at_100_c_l: 30.382905632421377,
            evaporate_at_100_c_l: 3.5726214027838643,
            yield_loss_l: 1,
            hops_added: true,
          },
        }),
      });
      next.commands.push({
        kind: "action",
        name: "add_gravity_ingredient",
        action_type: "gravity_ingredient",
        parameters: {},
        hints: [],
        timing: [],
        form: {
          schema: [
            {
              name: "name",
              label_key: "brew.journal.fields.ingredient",
              helper_key: "brew.messages.add_extract_help",
              selector: { text: {} },
            },
            { ...numberField, name: "amount", label_key: "brew.journal.fields.amount" },
          ],
          data: {},
        },
      });
    }
    if (["boilColdOnly", "boilHotZero"].includes(scenario)) {
      const topUp = next.commands.find(({ name }) => name === "add_top_up_water");
      topUp.parameters.boil_correction = true;
      topUp.parameters.kettle = {
        volume_l: 32.6,
        ...(scenario === "boilColdOnly"
          ? { planned_volume_l: 30, density_stale: true }
          : { volume_at_100_c_l: 0 }),
        density_sg: 1.055,
        volume_estimated: scenario === "boilColdOnly",
      };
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
  publishSparge(added) {
    state = { ...state, revision: state.revision + 1, sparge: sparge(added) };
    publish(state);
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
function writeRefinement(msg) {
  if (!brewHopRefinement || msg.expected_revision !== state.revision) throw Error(msg.type);
  const apply = msg.type === "brewery/brews/apply_hop_refinement";
  return new Promise((resolve, reject) => {
    window.fixture.finishHopWrite = (conflict = false) => {
      delete window.fixture.finishHopWrite;
      if (conflict === "lost") {
        reject(Error("Connection lost"));
        return;
      }
      state = { ...state, revision: state.revision + 1 };
      if (!conflict) {
        state.hop_refinement = {
          ...state.hop_refinement,
          current: {
            status: "available",
            ibu_42: apply ? (hopReference ? 17.8 : 24.9) : hopReference ? 17.6 : 25.3,
          },
          rows: state.hop_refinement.rows.map((row) =>
            row.index === 0
              ? { ...row, grams: apply ? (hopReference ? 20.6 : 35) : hopReference ? 20.3 : 31.5 }
              : row,
          ),
        };
        state.hop_correction = apply
          ? {
              proposal_id: msg.proposal_id,
              forecast: { baseline_ibu: state.hop_refinement.target_ibu_42 },
            }
          : undefined;
      }
      publish(state);
      resolve({ outcome: conflict ? "revision_conflict" : "applied", state });
    };
  });
}
function updateTransferCommands(snapshot) {
  const transfers = snapshot.journal[0].entries;
  const yeast = snapshot.commands.find(({ name }) => name === "record_transfer_yeast");
  yeast.parameters = {
    yeast_choices: ["US-05"],
    transfer_ids: transfers.map(({ entry }) => entry.id),
  };
  const finish = snapshot.commands.find(({ name }) => name === "finish_brew");
  finish.blocking_actions = transfers.some(({ entry }) => entry.yeast_index === null)
    ? ["record_transfer_yeast"]
    : [];
  finish.skipped_actions = [
    ...(snapshot.transferred_l === null ? ["measure_transfer_readings"] : []),
    "measure_og_sample",
    "measure_residual",
  ];
}

function writeTransfer(msg) {
  if (msg.expected_revision !== state.revision) throw Error("Unexpected transfer revision");
  const next = structuredClone(state);
  next.revision++;
  const entries = next.journal[0].entries;
  const { name, volume, temperature, yeast_index, entry_id } = msg.values;
  function accept() {
    updateTransferCommands(next);
    state = next;
    publish(state);
    return { outcome: "applied", state };
  }
  if (msg.action === "record_transfer") {
    if (!name || volume !== 6 || temperature !== undefined || yeast_index !== "none")
      throw Error("Unexpected second transfer values");
    entries.push({
      entry: {
        id: "transfer-split",
        stage: "transfer",
        type: "transfer",
        name,
        occurred_at: afterStart(120),
        measured_volume: { value: volume, unit: "l" },
        yeast_index: null,
      },
      can_delete: true,
    });
    next.transferred_l = next.residual_l = null;
    return accept();
  }
  const transfer = entries.find(({ entry }) => entry.id === entry_id);
  if (!transfer || !["none", "0"].includes(yeast_index)) throw Error("Unexpected yeast values");
  if (yeast_index === "0") {
    transfer.entry.yeast_index = 0;
    transfer.entry.yeast_occurred_at = afterStart(480);
    transfer.yeast_name = "US-05";
  } else {
    transfer.entry.yeast_index = null;
    delete transfer.entry.yeast_occurred_at;
    delete transfer.yeast_name;
  }
  const queuedAt = performance.now();
  return new Promise((resolve, reject) => {
    window.fixture.finishTransferYeast = (accepted) => {
      delete window.fixture.finishTransferYeast;
      if (accepted) resolve(accept());
      else reject({ code: "unauthorized" });
      return performance.now() - queuedAt;
    };
  });
}

function deferredMutation(msg) {
  return new Promise((resolve, reject) => {
    window.fixture.refuse = () => reject({ code: "unauthorized" });
    const before = state;
    window.fixture.settle = () => {
      let accepted = before;
      if (msg.action === "prepare_grain") {
        const entry = {
          id: "grain-1",
          type: "operation_completed",
          action: msg.action,
          occurred_at: date,
        };
        accepted = {
          ...before,
          revision: before.revision + 1,
          journal: [{ stage: before.stage, entries: [{ entry, can_delete: true }] }],
        };
      } else if (msg.values?.recipe_addition_index !== undefined) {
        const row = before.additions.find(
          ({ index, command }) =>
            String(index) === msg.values.recipe_addition_index && command === msg.action,
        );
        accepted = {
          ...before,
          revision: before.revision + 1,
          journal: [
            {
              stage: before.stage,
              entries: [
                {
                  entry: {
                    id: "addition-1",
                    type: "ingredient_added",
                    occurred_at: before.observed_at,
                    amount: row.amount,
                    ingredient_kind: row.kind,
                    recipe_addition_index: row.index,
                  },
                  can_delete: true,
                },
              ],
            },
          ],
        };
      } else if (msg.type === "brewery/brews/delete_entry") {
        accepted = { ...before, revision: before.revision + 1, journal: [] };
      }
      if (accepted.revision > state.revision) state = accepted;
      resolve({ outcome: "applied", state: accepted });
    };
  });
}

export const brewHandlers = {
  "brewery/brews/get"(msg) {
    if (brewHopRefinement && rejectHopRead) {
      rejectHopRead = false;
      throw Error("Read failed");
    }
    return readBrewState(msg.batch_id);
  },
  "brewery/brews/preview_gravity_raise"(msg) {
    if (params.has("gravityPortions")) {
      if (msg.expected_revision !== state.revision) throw Error(msg.type);
      if (msg.portion_id === "a" && msg.extract_percent === 0) return { outcome: "unreachable" };
      if (msg.portion_id === "a" && msg.extract_percent === 75)
        return {
          outcome: "calculated",
          dose_g: 1700,
          final_volume_l: 21,
          close_to_target: false,
        };
      if (msg.portion_id !== "b" || msg.extract_percent !== 82.5) throw Error(msg.type);
      window.fixture.updateGravityReading = () =>
        window.fixture.setActionDetails("boil", "newerGravity");
      return new Promise((resolve) => {
        window.fixture.releaseGravity = () => {
          delete window.fixture.releaseGravity;
          resolve({
            outcome: "calculated",
            dose_g: 2619.637274241,
            final_volume_l: 21.807394869491,
            close_to_target: false,
          });
        };
      });
    }
    if (msg.expected_revision !== state.revision || msg.extract_percent !== 82)
      throw Error(msg.type);
    return {
      outcome: "calculated",
      dose_g: 2619.637274241,
      final_volume_l: 21.807394869491,
      close_to_target: false,
    };
  },
  "brewery/brews/calculate_hop_refinement"(msg) {
    if (!brewHopRefinement || msg.expected_revision !== state.revision) throw Error(msg.type);
    return {
      batch_id: state.batch_id,
      revision: state.revision,
      basis: brewHopBasis,
      current: {
        status: "available",
        ibu_42: hopForecasts?.current ?? state.hop_refinement.current.ibu_42,
      },
      current_grams: state.hop_refinement.rows.map((row) => row.grams),
      target_ibu_42: state.hop_refinement.target_ibu_42,
      ...(noHopProposal
        ? { reason: "unreachable" }
        : {
            proposal_id: "native-refinement",
            proposed_grams: hopReference ? [20.6, 15] : [35, 12.34],
            proposed_ibu_42: hopForecasts?.proposed ?? state.hop_refinement.target_ibu_42,
          }),
    };
  },
  "brewery/brews/apply_hop_refinement": writeRefinement,
  "brewery/brews/reset_hop_refinement": writeRefinement,
  "brewery/brews/calculate_factual_ibu"(msg) {
    if (!hopReport || reportHopCalculated || msg.expected_revision !== state.revision) {
      throw Error(msg.type);
    }
    return new Promise((resolve) => {
      window.fixture.finishFactualIbu = () => {
        reportHopCalculated = true;
        state = { ...state, revision: state.revision + 1 };
        resolve({ outcome: "applied", state });
      };
    });
  },
  "brewery/brews/report"(msg) {
    const unknownExtract = {
      density: null,
      mass_kg: null,
      potential_kg: null,
      efficiency_pct: null,
    };
    const report = {
      batch_id: hopReport ? msg.batch_id : state.batch_id,
      revision: state.revision,
      observed_at: reportObservedAt,
      stage: state.stage,
      elapsed_seconds: 0,
      stages: [],
      cooling: [],
      ph: [],
      density: [],
      ...(hopRefinementReport && {
        planned_hops: [
          { index: 0, name: reportHopName, amount: { value: 35, unit: "g" } },
          { index: 1, name: "Saaz", amount: { value: 12, unit: "g" } },
        ],
      }),
      ...(hopReport &&
        precisionSummary && {
          planned_hops: [
            { index: 0, name: reportHopName, amount: { value: 0.030654, unit: "kg" } },
          ],
        }),
      additions: hopReport ? reportHopAdditions : [],
      ...(hopReport && {
        factual_ibu: {
          accepted: hopRefinementReport
            ? { baseline_ibu: 25.3, model_version: "smph-1", input_basis: "a".repeat(64) }
            : null,
          ...(hopRefinementReport && {
            at_start: {
              baseline_ibu: 26.1,
              model_version: "smph-1",
              input_basis: "b".repeat(64),
            },
          }),
          ...(reportHopCalculated && {
            fermenters:
              msg.batch_id === "batch-2"
                ? [{ id: "other", name: "Other fermenter" }]
                : reportFermenters,
          }),
          comparison_reason: "no_accepted_forecast",
          calculation: { action: reportHopCalculated ? null : "first" },
          actual: reportHopCalculated
            ? {
                basis_version: 1,
                input_basis: "a".repeat(64),
                model_version: "smph-1",
                age_days: 42,
                status: "partial",
                ibu_42: 0,
                malt_ibu: 0,
                issues: ["hop_fact"],
              }
            : null,
        },
      }),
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
    if (nonGrainReport) {
      const heat = nonGrainReport === "heat";
      const split = nonGrainReport === "split";
      const transfer = ["transfer", "transfer-missing"].includes(nonGrainReport);
      const transferMissing = nonGrainReport === "transfer-missing";
      Object.assign(report, {
        mixed_series: split ? ["ph", "density"] : [],
        conclusion_issues: [
          ...(!transfer
            ? [
                {
                  conclusion: "final_density",
                  point: "fermenters",
                  reason: "missing_fact",
                  subject: "confirmed_og_basis",
                },
              ]
            : []),
          ...(heat
            ? [
                {
                  conclusion: "evaporation_balance",
                  point: "wort",
                  reason: "missing_fact",
                  subject: "heat_end_volume",
                },
              ]
            : []),
          ...(transferMissing
            ? [
                {
                  conclusion: "physical_transfer",
                  point: "fermenters",
                  reason: "missing_fact",
                  subject: "transfer_volume",
                },
              ]
            : []),
          {
            conclusion: "extract_mass",
            point: "fermenters",
            reason: "missing_fact",
            subject: "fermenter_density",
          },
          {
            conclusion: "water_yield",
            point: "fermenters",
            reason: "zero_denominator",
            subject: "added_water",
          },
        ],
        volumes: {
          final_output_l: split ? null : 19,
          final_output_issue: split ? "missing" : null,
          planned_output_l: 20,
          total_water_l: 0,
          water_yield_pct: null,
          has_transfer: transfer,
          transferred_l: transfer && !transferMissing ? 12 : null,
          thermal_stage: heat ? "heating" : null,
          final_ratio_l_per_kg: 0,
          initial_ratio_l_per_kg: 0,
          planned_initial_ratio_l_per_kg: 0,
          planned_final_ratio_l_per_kg: 0,
          evaporation_balance_l: null,
          evaporation_l_per_hour: null,
          evaporation_pct_per_hour: null,
        },
      });
    }
    if (hopReport && msg.batch_id === "batch-1" && holdCalendarRead) {
      holdCalendarRead = false;
      return new Promise((resolve) => {
        window.fixture.releaseCalendarReport = () => resolve(report);
      });
    }
    return report;
  },
  "brewery/batches/start"(msg) {
    if (startHop === null) throw { code: "unauthorized" };
    if (startedHopBatch || msg.expected_revision !== 5 || msg.expected_recipe_revision !== 1)
      throw { code: "planning_conflict" };
    if ((msg.use_recipe_hops === true) !== (startHop !== "current"))
      throw { code: "invalid_format" };
    return new Promise((resolve) => {
      window.fixture.releaseHopStart = () => {
        startedHopBatch = {
          batch: {
            id: msg.batch_id,
            brew: { recipe, planned_at: date, started_at: date, journal: [] },
            hop_plan: structuredClone(startHopPlan),
            hop_plan_at_start: msg.use_recipe_hops === true ? "recipe" : "plan",
          },
          revision: 6,
          recipe_revision: 1,
        };
        state = {
          ...snapshot("boil"),
          batch_id: msg.batch_id,
          revision: 6,
          additions: additionProjection("boil"),
        };
        resolve(structuredClone(startedHopBatch));
      };
    });
  },
  "brewery/brews/execute"(msg) {
    if (measurementStates) {
      const activeTransitions = [
        ["heatActive", "finish_heating", "heatCooling"],
        ["extractPreBoil", "start_boil", "extractBoil"],
        ["mixActive", "measure_sample", "mixSampled"],
        ["mixSampled", "confirm_og_basis", "mixConfirmed"],
        ["mixConfirmed", "finish_to_fermenter_preparation", "mixFermenter"],
      ];
      const next = activeTransitions.find(
        ([from, action]) => state === measurementStates[from] && msg.action === action,
      );
      if (next) {
        if (msg.expected_revision !== state.revision) throw Error("Unexpected active brew CAS");
        const command = state.commands.find(({ name }) => name === msg.action);
        if (command.skipped_actions?.length && !msg.confirm_skips) {
          return {
            outcome: "confirmation_required",
            state,
            skipped_actions: command.skipped_actions,
          };
        }
        if (next[0] === "mixActive") {
          return new Promise((resolve, reject) => {
            window.fixture.releaseMixSample = (accept) => {
              if (!accept) {
                reject({ code: "unauthorized" });
                return;
              }
              state = measurementStates[next[2]];
              resolve({ outcome: "applied", state });
            };
          });
        }
        if (msg.action === "confirm_og_basis") {
          if (msg.values?.comparable !== true)
            throw { code: "invalid_brew_input", translation_domain: "brewery" };
          const fact = measurementStates[next[2]].journal.at(-1).entries.at(-1).entry;
          if (msg.values.portion_id !== fact.portion_id) throw Error("Unexpected OG basis portion");
        }
        state = measurementStates[next[2]];
        return { outcome: "applied", state };
      }
      if (state === measurementStates.boil && msg.action === "measure_end_sample") {
        state = measurementStates.sampleSaved;
      } else if (state === measurementStates.cooling && msg.action === "observe_wort") {
        return new Promise((resolve) => {
          window.fixture.releaseCoolingObservation = () => {
            state = measurementStates.coolingSaved;
            resolve({ outcome: "applied", state });
          };
        });
      } else if (
        state === measurementStates.automaticCooling &&
        msg.action === "prepare_fermenter"
      ) {
        state = measurementStates.automaticReady;
      } else if (state === measurementStates.automaticReady && msg.action === "finish_cooling") {
        state = measurementStates.automaticTransfer;
      } else if (state === measurementStates.heatCooling && msg.action === "observe_wort") {
        const [portion] = state.commands
          .find(({ name }) => name === "observe_wort")
          .form.schema.find(({ name }) => name === "portion_id").selector.select.options;
        if (
          msg.expected_revision !== state.revision ||
          msg.values?.portion_id !== portion.value ||
          msg.values?.temperature !== 42
        )
          throw Error("Unexpected first cooling observation");
        state = measurementStates.heatMeasured;
      } else if (state === measurementStates.heatMeasured && msg.action === "add_spice") {
        if (msg.expected_revision !== state.revision || msg.values?.recipe_addition_index !== "0")
          throw Error("Unexpected cooling addition");
        state = measurementStates.heatAdded;
      } else {
        throw Error(`Unexpected measurement command: ${msg.action} in ${state.stage}`);
      }
      return { outcome: "applied", state };
    }
    if (spargeProgressScenario && msg.action === "add_sparge_water") {
      const accepted = {
        ...state,
        revision: state.revision + 1,
        sparge: sparge(state.sparge.added_l + 2),
      };
      return new Promise((resolve, reject) => {
        window.fixture.refuse = () => reject({ code: "unauthorized" });
        window.fixture.settle = () => {
          if (accepted.revision > state.revision) state = accepted;
          resolve({ outcome: "applied", state: accepted });
        };
      });
    }
    if (
      params.has("transferWrites") &&
      ["record_transfer", "record_transfer_yeast"].includes(msg.action)
    )
      return writeTransfer(msg);
    if (blockerScenario && msg.action === "finish_brew") {
      return {
        outcome: "confirmation_required",
        state,
        skipped_actions: ["measure_residual"],
      };
    }
    return deferredMutation(msg);
  },
  "brewery/brews/delete_entry": deferredMutation,
};
