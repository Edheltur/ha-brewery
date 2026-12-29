import {
  matchesPrecisionPriming,
  precisionPrimingResult,
  createBatches,
  snapshot as sessionSnapshot,
} from "./carbonation.js";
import "./modules.js";
import { load } from "./runtime.js";
import "./card/brewery-card.js";
const params = new URLSearchParams(location.search);
const language = params.get("lang") || "en";
if (params.has("hopPassport")) {
  // The standalone fixture does not start HA's application language loader.
  // Initialize the pinned HA Intl polyfills and load its real locale data.
  await load(29585);
  await load(73480).K(language);
}
document.documentElement.lang = language;
document.documentElement.style.fontSize = params.has("nativeControlFont")
  ? "20px"
  : params.has("large")
    ? "200%"
    : "";
document.body.classList.toggle("dark", params.has("dark"));
// The standalone fixture has no HA theme provider. Supply the missing theme
// inputs for both builds, without styling the controls or their shadow roots.
if (params.has("operationRows") || params.has("technologyInline")) {
  document.body.style.cssText += `
    --wa-border-style: solid;
    --wa-focus-ring: 2px solid var(--primary-color);
    --wa-focus-ring-offset: 2px;
    --wa-color-brand-on-loud: white;
    --ha-border-width-md: 2px;
    --ha-color-border-neutral-normal: var(--secondary-text-color);
    --ha-color-border-neutral-loud: var(--primary-text-color);
    --ha-color-fill-primary-loud-resting: var(--primary-color);
    --primary-color: #038aca;
    --secondary-background-color: ${params.has("dark") ? "#303030" : "#efefef"};
  `;
}
if (params.has("technologyInline")) {
  document.body.style.cssText += `
    color: var(--primary-text-color);
    --ha-color-fill-primary-normal-resting: var(--primary-color);
    --ha-color-border-primary-loud: var(--primary-color);
    --ha-color-on-primary-normal: white;
    --ha-color-on-neutral-normal: var(--primary-text-color);
    --ha-color-fill-disabled-quiet-resting: var(--secondary-background-color);
  `;
}
const buttonStyles = params.has("buttonStyles");
const batchShopping = params.has("batchShopping");
let preparationIce = false;
let heldPreparationRead = batchShopping ? { enabled: false } : undefined;
let preparationRevision = 5;
const numericEditors = params.has("numericEditors");
if (numericEditors) {
  await Promise.all(
    ["ha-input", "ha-checkbox", "ha-expansion-panel", "ha-tab-group"].map((tag) =>
      customElements.whenDefined(tag),
    ),
  );
}
const brew = params.has("brew");
const batchStatus = params.get("batch") ?? "active";
const date = "2026-10-25T02:00:00Z";
const exportDates = params.has("exportDates");
const regionalClock = params.has("regionalHopClock");
const timeZone = regionalClock
  ? "Asia/Yekaterinburg"
  : exportDates && batchStatus === "planned"
    ? "Pacific/Honolulu"
    : "Europe/Riga";
const startedAt = exportDates ? "2026-10-26T22:30:00Z" : date;
const endedAt = exportDates ? "2026-10-28T01:00:00Z" : date;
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

const precisionSummary = params.has("precisionSummary");
const primingVisual = params.has("primingVisual");
if (primingVisual) {
  const cold = params.has("coldCarbonation");
  document.body.style.color = "var(--primary-text-color)";
  const { load } = await import("./runtime.js");
  const context = load(97403);
  const values = new Map([
    [
      context.D5,
      {
        localize: (key) => key,
        language,
        translationMetadata: { translations: {} },
        loadBackendTranslation: async () => {},
      },
    ],
    [context.iN, {}],
    [context.Hd, { entities: {}, devices: {}, areas: {}, floors: {} }],
    [context.WF, { userData: {}, auth: {} }],
  ]);
  document.addEventListener("context-request", (event) => {
    if (values.has(event.context)) event.callback(values.get(event.context));
  });
  load(7108);
  if (!cold) load(41420);
  if (!cold) {
    window.registerPrimingControls = async () => {
      for (const id of [15785, 66640, 59810, 29470]) load(id);
    };
  }
}
const primingPrecision = params.has("primingPrecision");
const carbonationActions = params.has("carbonationActions") || primingPrecision;
const carbonationWrites = [];
const carbonationBatches = createBatches(primingPrecision);
const carbonationSnapshot = (id) => sessionSnapshot(id, carbonationBatches, recipe);
let holdCarbonationAck;
let heldPrimingPreview;
let carbonationAckCount = 0;
const recipe = {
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
const hopPassport = params.has("hopPassport");
const hopRange = params.has("hopRange") || hopPassport;
const qaPassport = {
  revision: 1,
  package: {
    id: "ea3cc848-5505-474d-b01b-ec8f4b9965a1",
    facts: {
      name: "Magnum",
      declared_aa_pct: 14,
      observed_on: "2026-12-28",
      retail_repacked: {
        precision: "month",
        value: "2026-11",
        source: "reported",
      },
      industrial_packed: { precision: "month", value: "2025-11", source: "reported" },
      purchased: { precision: "month", value: "2026-12", source: "reported" },
      retail_storage: { temperature_c: 4 },
      home_storage: { packaging: "air" },
    },
  },
};
const passportCandidates = [
  ["east-kent-golding", "East Kent Golding", ["Royaume-Uni"], 5.5],
  [
    "golding-two",
    "East Kent Golding",
    ["Royaume-Uni", "Territoire expérimental des producteurs de houblon du nord"],
    5.8,
  ],
].map(([slug, name, countries, aa]) => ({
  key: { slug, source: "listehoublon", version: "fixture" },
  name,
  countries,
  aa_pct: { kind: "point", value: aa },
}));
let passportRows = [
  qaPassport,
  { ...qaPassport, package: { ...qaPassport.package, id: "ea3cc848-5505-474d-b01b-ec8f4b9965a2" } },
  {
    ...qaPassport,
    package: {
      id: "ea3cc848-5505-474d-b01b-ec8f4b9965a3",
      facts: {
        ...qaPassport.package.facts,
        name: "Magnum · Northern growing region with a long package description",
        declared_aa_pct: 0,
      },
    },
  },
];
if (params.has("passportDeletion")) {
  passportRows = passportRows.map((row, index) => ({
    ...row,
    package: {
      ...row.package,
      facts: {
        ...row.package.facts,
        name: "Magnum " + "ExperimentalNorthernBrewer".repeat(8),
        declared_aa_pct: index === 0 ? 5.01 : 5.04,
      },
    },
  }));
}

const rangeHop = {
  name: "Cascade",
  amount: { unit: "g", value: 31.5 },
  alpha_acid: { value: 5.7 },
  timing: { use: "add_to_boil", time: { unit: "min", value: 60 } },
};
const rangeDose = {
  recipe_addition_index: 0,
  variety: "Cascade",
  grams: 31.5,
  in_correction_group: true,
};
const rangeBounds = { lower_ibu: 21.3, upper_ibu: 22.8, coverage: "3/27" };
const missingHopInputs = params.has("unavailableHopResult");
const unknownRangeF = params.has("unknownRangeF");
const rangeBasis = { scale: 1, conditions: missingHopInputs ? {} : { chiller_type: "plate" } };
const startHop = params.get("staleHopStart");
const startHopPlan = {
  additions: [{ recipe_addition_index: 0, variety: "Magnum", grams: 31.5 }],
  packages: {},
};
let startedHopBatch;
if (startHop !== null) {
  recipe.beerjson.ingredients.hop_additions = [
    { ...rangeHop, name: "Magnum", amount: { value: 24, unit: "g" } },
  ];
}
const assignedRange = params.has("assignedHopRange");
const noHopPackages = params.has("noHopPackages");
const hopEditorQa = params.has("hopEditorQa") || noHopPackages;
const rangeRows = [
  [
    hopEditorQa ? "Magnum" : "Magnum · Northern growing region with a long package description",
    noHopPackages ? 16 : hopEditorQa ? 20 : 31.5,
    "e2f765c2-8732-44c8-be52-70738d619bb1",
    "month",
    "2026-11",
    "2026-12-01",
    0.9773345336599928,
  ],
  [
    hopEditorQa
      ? "East Kent Golding"
      : "East Kent Golding · Long English retail label for the aroma addition",
    noHopPackages ? 12 : 15,
    "4ea490ce-d719-4965-960c-4c811d8fbb03",
    "month",
    "2026-11",
    "2026-12-02",
    hopEditorQa ? 0.9781 : 0.9803940892907503,
  ],
].map(([name, grams, id, precision, value, evaluated_on, factor], index) => ({
  // Draft differs from the original dose only in scenarios with a forecast.
  original: {
    ...rangeHop,
    name,
    amount: { unit: "g", value: index === 0 && !noHopPackages ? 20 : grams },
    timing: {
      ...rangeHop.timing,
      time: { unit: "min", value: index === 0 ? 60 : 10 },
      ...(index === 1 && { duration: { unit: "min", value: 120 } }),
    },
  },
  dose: {
    recipe_addition_index: index,
    ...(!noHopPackages && (!hopEditorQa || index === 1) ? { package_id: id } : {}),
    variety: name,
    grams: missingHopInputs && index === 0 && !noHopPackages ? 20 : grams,
    in_correction_group: index === 0,
  },
  correctable: true,
  snapshot: {
    passport: {
      id,
      facts: {
        name,
        declared_aa_pct: hopEditorQa ? 5.5 : 5.7,
        purchased: { precision, value, source: "reported" },
      },
    },
    evaluated_on,
    ...(unknownRangeF && index === 0
      ? { unavailable_reason: "missing_start" }
      : { aging: { factor, ...(hopEditorQa && { remaining_aa: 0.0537955 }) } }),
  },
}));
const rangePackages = assignedRange
  ? Object.fromEntries(
      rangeRows
        .filter(({ dose }) => dose.package_id)
        .map(({ snapshot }) => [snapshot.passport.id, snapshot]),
    )
  : {};
const initialRangePlan = assignedRange
  ? { additions: rangeRows.map(({ dose }) => dose), packages: rangePackages }
  : undefined;
let savedRangePlan;
let rangeComparison;
let rangeConfirmation;
if (params.has("hopRange")) {
  Object.assign(recipe.beerjson, {
    type: "all grain",
    batch_size: { unit: "l", value: 25 },
    original_gravity: { unit: "sg", value: 1.055 },
    boil: { boil_time: { unit: "min", value: 60 }, pre_boil_size: { unit: "l", value: 29 } },
  });
  if (missingHopInputs) {
    delete recipe.beerjson.original_gravity;
    delete recipe.beerjson.boil;
  }
}
if (hopRange)
  recipe.beerjson.ingredients.hop_additions = assignedRange
    ? rangeRows.map(({ original }) => original)
    : [rangeHop];
const notesMode = params.get("recipeNotes");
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
const notesBeforeStart = params.has("notesBeforeStart");
let catalogRecipe = recipe;
const scaledNotesRecipe = notesMode ? structuredClone(recipe) : undefined;
if (scaledNotesRecipe && params.get("scale") !== "1") {
  scaledNotesRecipe.beerjson.ingredients.fermentable_additions.at(-1).amount.value = 750;
}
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

if (params.has("recipeComposition")) {
  catalogRecipe.beerjson.batch_size = { value: 20, unit: "l" };
  catalogRecipe.beerjson.ingredients.fermentable_additions[0].name =
    "Pale malt with a deliberately long ingredient name for the compact recipe layout";
}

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
        row("hop", 5, 5, "Unscheduled hop", 12.34567890123456, "g", null, null),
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
const sparge = (added_l) => ({ added_l, planned_l: 8, remaining_l: 8 - added_l });
const measurementStates = params.has("measurements")
  ? await fetch("./measurement-states.json").then((response) => response.json())
  : undefined;
let state = measurementStates?.boil ?? snapshot("lautering");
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
const hopReport = params.has("hopReport");
const nonGrainReport = params.get("nonGrainReport");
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
const brewHopRefinement = params.has("brewHopRefinement");
const brewHopBasis = {
  post_boil_l: 28,
  volume_source: "plan",
  post_boil_sg: 1.047,
  density_source: "plan",
  post_boil_ph: 5.2,
  ph_source: "sample",
};
if (brewHopRefinement) {
  state = {
    ...snapshot("pre_boil"),
    hop_refinement: {
      basis: brewHopBasis,
      target_ibu_42: 26.1,
      rows: [
        {
          index: 0,
          name: "Northern Brewer Cascade with a long cultivar designation",
          grams: 31.5,
          timing: { use: "add_to_boil", time: { value: 60, unit: "min" } },
        },
        {
          index: 1,
          name: "Saaz",
          grams: 12.34,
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
const hopRefinementReport = hopReport && params.has("hopRefinementReport");
const reportHopName = "Northern Brewer Cascade with a long cultivar designation";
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
let startProjection = {};
let failBatchRead = false;
let failRecipeRead = false;
let failBrewSubscription = false;
const blockerScenario = params.has("blockers");
let rejectHopRead = false;
let noHopProposal = false;
let hopForecasts;
window.fixture = {
  hopContext(change, bump = false) {
    state = {
      ...state,
      ...change,
      revision: state.revision + Number(bump),
    };
    publish(state);
  },
  hopSnapshot: () => structuredClone(state),
  setHopForecasts(forecasts, number_format) {
    hopForecasts = forecasts;
    el.hass = { ...client, locale: { number_format } };
  },
  failHopRead() {
    rejectHopRead = true;
  },
  noHopProposal(value) {
    noHopProposal = value;
  },
  hopConnection(connected) {
    connection.connected = connected;
    connection.dispatchEvent(new Event(connected ? "ready" : "disconnected"));
  },
  carbonationWrites,
  get carbonationAckCount() {
    return carbonationAckCount;
  },
  holdPrimingPreview() {
    heldPrimingPreview = { ...Promise.withResolvers(), claimed: false };
  },
  releasePrimingPreview(result) {
    const held = heldPrimingPreview;
    heldPrimingPreview = undefined;
    held.resolve(result);
  },
  holdCarbonationSave() {
    holdCarbonationAck = Promise.withResolvers();
  },
  releaseCarbonationSave() {
    const pending = holdCarbonationAck;
    holdCarbonationAck = undefined;
    pending.resolve();
  },
  updateCarbonationPortion(destination) {
    const batch = carbonationBatches.get("batch-2");
    batch.carbonations[0].destination = destination;
    batch.revision++;
  },
  switchCarbonationUser(id) {
    this.updateCarbonationPortion("Portion B under second user");
    el.hass = { ...client, user: { id, is_admin: true } };
  },
  refreshPreparationWithIce(enabled) {
    heldPreparationRead = { enabled };
    this.reconnect();
  },
  disconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
  },
  reconnect({ fail = false } = {}) {
    failBatchRead = fail && batchStatus === "planned";
    failBrewSubscription = fail && brew;
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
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
  refuseRecipeRefresh() {
    failRecipeRead = true;
    connection.dispatchEvent(new Event("ready"));
  },
  setAdmin(is_admin) {
    el.hass = { ...client, user: { is_admin } };
  },
  setStartProjection(next) {
    startProjection = next;
  },
  setBlockers(blocking_actions, deliver = true) {
    const next = snapshot("transfer");
    next.commands.find(({ name }) => name === "finish_brew").blocking_actions = blocking_actions;
    state = { ...next, revision: state.revision + 1 };
    if (deliver) publish(state);
    return state.revision;
  },
  stages: activeStages.map(({ name }) => name),
  setMeasurementStage(stage) {
    state = measurementStates[stage];
    publish(state);
  },
  setCooling() {
    state = {
      ...snapshot("cooling"),
      revision: state.revision + 1,
      observed_at: afterStart(300),
      cooling: [92, 75, 58, 44, 32].map((temperature_c, index) => ({
        occurred_at: afterStart(index * 60),
        temperature_c,
      })),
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
    if (scenario === "mashWater") {
      next.stage_program = { mash_water: { value: 40, unit: "l" } };
      if (stage === "mashing") next.stage_program.mash_water_source = "plan";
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
const waterPlanning = params.get("waterPlanning");
const nonGrainWater = waterPlanning === "mead";
const technologyInline = params.has("technologyInline");
let usePrechiller = true;
let coolingReply;
let passportListReply;
let passportUpdateReply;
if (params.has("waitingFeedback")) {
  window.fixture.holdCooling = () => {
    coolingReply = Promise.withResolvers();
  };
  window.fixture.finishCooling = () => coolingReply.resolve();
  window.fixture.holdPassportList = () => {
    passportListReply = Promise.withResolvers();
  };
  window.fixture.finishPassportList = (refuse) => passportListReply.resolve(refuse);
}

let recipeWater = { revision: 1, targets: { calcium: 55 } };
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
let waterMessageId = 0;
window.waterReplies = waterReplies;
function waterBatch() {
  return {
    batch: {
      id: "batch-1",
      brew: { recipe_id: recipe.id, planned_at: date },
      ...(kettleScaleOutdated && { recipe_scale: 0.5 }),
      ...(nonGrainWater && { recipe_scale: meadScale }),
      ...(technologyInline && {
        clarifications: {
          chiller_type: "immersion",
          use_prechiller: usePrechiller,
          milling_indices: [0],
          grain_conditioning: { value: 2, unit: "%" },
        },
      }),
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
          chiller_type: "immersion",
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

function readBrewState(batchId) {
  return hopReport ? { ...state, batch_id: batchId } : state;
}
const calls = [];
window.calls = calls;
const connection = Object.assign(new EventTarget(), {
  connected: true,
  subscribeMessage: async (cb, msg) => {
    if (msg.type === "brewery/brews/subscribe") {
      if (blockerScenario || params.has("visualEvidence")) calls.push(msg);
      if (failBrewSubscription) {
        failBrewSubscription = false;
        throw { code: "unauthorized" };
      }
      publish = cb;
      cb(readBrewState(msg.batch_id));
    }
    return async () => {};
  },
});
window.setWaterTargets = (targets) => {
  waterTargets = targets;
  waterRevision++;
  connection.dispatchEvent(new Event("ready"));
};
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
const callWS = async (msg) => {
  if (waterPlanning) msg.id = ++waterMessageId;
  calls.push(msg);
  switch (msg.type) {
    case "brewery/hop_packages/list":
      if (!hopPassport) throw Error(msg.type);
      if (passportListReply) {
        const reply = passportListReply;
        const outcome = await reply.promise;
        if (outcome === "empty") return [];
        if (outcome) throw { code: "unauthorized" };
      }
      return structuredClone(passportRows);
    case "brewery/hop_packages/delete": {
      if (!params.has("passportDeletion")) throw Error(msg.type);
      const old = passportRows.find(({ package: passport }) => passport.id === msg.package_id);
      if (!old || msg.expected_revision !== old.revision) throw Error("revision_conflict");
      passportRows = passportRows.filter((row) => row !== old);
      return null;
    }
    case "brewery/hop_packages/search":
      if (!hopPassport) throw Error(msg.type);
      return structuredClone(passportCandidates);
    case "brewery/hop_packages/preview":
      if (!hopPassport) throw Error(msg.type);
      return {
        evaluated_on: "2026-12-28",
        aging_version: "garetz-1/month-midpoint-1",
        aging: {
          start: "2025-11-15",
          retail: "2026-11-15",
          purchase: "2026-12-14",
          period_days: [365, 29, 14],
          factor: 0.96,
          remaining_aa: 0.134,
        },
      };
    case "brewery/hop_packages/create": {
      if (!hopPassport) throw Error(msg.type);
      const candidate = passportCandidates.find(({ key }) => key.slug === msg.selection?.slug);
      const row = {
        revision: 1,
        package: {
          id: "ea3cc848-5505-474d-b01b-ec8f4b9965a4",
          facts: msg.facts,
          ...(candidate && { catalog: { key: candidate.key, card: candidate } }),
        },
      };
      passportRows.push(row);
      return structuredClone(row);
    }
    case "brewery/hop_packages/update": {
      if (!hopPassport) throw Error(msg.type);
      const old = passportRows.find(({ package: passport }) => passport.id === msg.package_id);
      if (!old || msg.expected_revision !== old.revision) throw Error("revision_conflict");
      const row = {
        ...old,
        revision: old.revision + 1,
        package: { id: msg.package_id, facts: msg.facts },
      };
      if (passportUpdateReply) {
        const reply = passportUpdateReply;
        passportUpdateReply = undefined;
        await reply.promise;
      }
      passportRows = passportRows.map((item) => (item === old ? row : item));
      return structuredClone(row);
    }
    case "brewery/recipes/list":
      return brew || (buttonStyles && params.has("empty"))
        ? []
        : [
            { id: "stout", name: "Dry stout", revision: 1, glass: "pint" },
            ...(secondNotesRecipe
              ? [{ id: secondNotesRecipe.id, name: "Other recipe", revision: 1, glass: "pint" }]
              : []),
          ];
    case "brewery/batches/list":
      return brew || params.has("batch")
        ? [
            {
              batch_id: "batch-1",
              recipe_id: "stout",
              recipe_name: "Dry stout",
              planned_at: date,
              status: startedHopBatch ? "active" : batchStatus,
              revision: startedHopBatch ? 6 : 5,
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
    case "brewery/batches/create_form":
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
    case "brewery/batches/preview_scaling":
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
    case "brewery/batches/preview_draft_water_plan":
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
    case "brewery/batches/set_water_volumes":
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
    case "brewery/batches/preview_hop_calculation":
    case "brewery/batches/search_hop_calculation":
    case "brewery/batches/range_hop_calculation": {
      if (!hopRange) throw Error(msg.type);
      if (
        hopEditorQa &&
        window.fixture.hopReadConflict &&
        msg.type.endsWith("/preview_hop_calculation")
      ) {
        window.fixture.hopReadConflict = false;
        throw { code: "planning_conflict" };
      }
      const expanded = msg.type.endsWith("/range_hop_calculation");
      const search = msg.type.endsWith("/search_hop_calculation");
      const additions = JSON.stringify(msg.additions);
      const comparison = expanded && msg.comparison_id ? rangeComparison : undefined;
      if (
        msg.comparison_id &&
        (comparison?.id !== msg.comparison_id || comparison.additions !== additions)
      ) {
        throw Error("Range requires the current search comparison");
      }
      if (expanded) {
        await new Promise((resolve) => (window.fixture.finishRange = resolve));
      }
      const changedDose = msg.additions[0]?.in_correction_group === false;
      if (params.has("refreshHopBasis") && changedDose && !expanded && !search) {
        await new Promise((resolve) => (window.fixture.finishBasisPreview = resolve));
      }
      const missing = { status: "missing_input" };
      const { original_gravity, boil, batch_size } = recipe.beerjson;
      const missingInputs = [
        !original_gravity && "original_gravity",
        !boil && "boil",
        !boil?.pre_boil_size && "pre_boil_volume",
        !rangeBasis.conditions.chiller_type && "chiller",
      ].filter(Boolean);
      const hasMissingInputs = params.has("hopRange") && missingInputs.length > 0;
      if (params.has("hopRange") && !batch_size?.value)
        throw Error("Hop calculation needs the batch volume");
      const missingPackage =
        hopEditorQa && msg.additions.some(({ grams, package_id }) => grams > 0 && !package_id);
      const target = { status: "available", ibu_42: noHopPackages ? 15.8 : 36.1 };
      const current =
        unknownRangeF || hasMissingInputs || missingPackage
          ? missing
          : { status: "available", ibu_42: 22.8 };
      const original =
        unknownRangeF || hasMissingInputs || missingPackage
          ? missing
          : { status: "available", ibu_42: 20.5 };
      const result = {
        batch_id: msg.batch_id,
        batch_revision: savedRangePlan ? 6 : 5,
        recipe_revision: 1,
        model: changedDose ? "smph-refresh" : "smph-1",
        draft: {
          basis: rangeBasis,
          additions: msg.additions,
          packages: structuredClone(rangePackages),
          ...((missingHopInputs || hopEditorQa) && {
            author_ibu: { value: { value: 28, unit: "IBU" } },
          }),
        },
        target: hasMissingInputs ? missing : target,
        current,
        original,
        ...(hasMissingInputs && { missing_inputs: missingInputs }),
      };
      if (search && noHopPackages && !changedDose) {
        rangeComparison = {
          id: "qa-no-packages",
          additions,
          label: {
            grams: [16, 12],
            status: "missing_input",
            factor: null,
            forecast: missing,
            scenario_forecast: missing,
          },
        };
      } else if (search && !hasMissingInputs && !missingPackage && !changedDose) {
        const label = {
          grams: assignedRange ? [35, 15] : [35],
          status: "confirmed",
          factor: 1.75,
          scenario_forecast: target,
          forecast: unknownRangeF ? missing : { status: "available", ibu_42: 25.4 },
        };
        rangeComparison = {
          id: "search-comparison",
          additions,
          label,
          aged: {
            ...label,
            status: unknownRangeF ? "missing_input" : "budget",
            factor: null,
            scenario_forecast: label.forecast,
          },
        };
      } else {
        rangeComparison = comparison ? { ...comparison, id: "range-comparison" } : undefined;
      }
      if (rangeComparison) {
        const { id, label, aged } = rangeComparison;
        Object.assign(result, { comparison_id: id, label, aged });
      }
      rangeConfirmation =
        current.status === "available"
          ? { id: rangeComparison?.id ?? (expanded ? "expanded" : "basic"), additions }
          : undefined;
      if (rangeConfirmation) result.confirmation_id = rangeConfirmation.id;
      if (expanded) {
        const unavailable = { coverage: "0/?", reason: "missing_input" };
        result.scenario_ranges = {
          current:
            current.status === "available"
              ? { bounds: rangeBounds, coverage: "3/27", reason: "budget" }
              : unavailable,
          original:
            original.status === "available" ? { coverage: "0/27", reason: "budget" } : unavailable,
          ...(rangeComparison && {
            label: noHopPackages
              ? unavailable
              : {
                  bounds: { lower_ibu: 35.2, upper_ibu: 37.4, coverage: "9/9" },
                  coverage: "9/9",
                },
            ...(!noHopPackages && {
              aged: unknownRangeF ? unavailable : { coverage: "0/27", reason: "budget" },
            }),
          }),
        };
      }
      if (rangeConfirmation && result.scenario_ranges) {
        const { bounds, coverage, reason } = result.scenario_ranges.current;
        rangeConfirmation.range = { ...bounds, coverage, ...(reason && { reason }) };
      }
      window.fixture.hopCalculation = structuredClone(result);
      return result;
    }
    case "brewery/batches/save_hop_plan":
      if (
        !hopRange ||
        (unknownRangeF || hopEditorQa
          ? "confirmation_id" in msg
          : rangeConfirmation?.id !== msg.confirmation_id ||
            rangeConfirmation.additions !== JSON.stringify(msg.additions))
      )
        throw Error(msg.type);
      savedRangePlan = {
        additions: structuredClone(msg.additions),
        packages: structuredClone(rangePackages),
        basis: rangeBasis,
        ...(!unknownRangeF &&
          !hopEditorQa && {
            target_ibu: 36.1,
            forecast: {
              baseline_ibu: 22.8,
              ...(rangeConfirmation.range && { range: rangeConfirmation.range }),
              model_version: "smph-1",
            },
          }),
      };
      return { batch: { id: "batch-1", hop_plan: structuredClone(savedRangePlan) }, revision: 6 };
    case "brewery/carbonation/get":
      if (!primingVisual) throw Error(msg.type);
      if (carbonationActions) return carbonationSnapshot(msg.batch_id);
      return {
        revision: 5,
        devices: [],
        transferred_volume_l: 30,
        batch: { id: msg.batch_id, brew: { recipe }, carbonations: [] },
      };
    case "brewery/carbonation/save": {
      if (!carbonationActions) throw Error(msg.type);
      // Match the websocket serialization boundary, including Vue draft objects.
      msg = JSON.parse(JSON.stringify(msg));
      carbonationWrites.push(msg);
      const batch = carbonationBatches.get(msg.batch_id);
      if (msg.expected_revision !== batch.revision) throw { code: "revision_conflict" };
      const index = batch.carbonations.findIndex((row) => row.id === msg.session_id);
      let session = msg.session;
      if (primingPrecision && session) {
        if (!matchesPrecisionPriming(session)) throw { code: "invalid_carbonation" };
        const calculation =
          index < 0 ? precisionPrimingResult : batch.carbonations[index].priming.calculation;
        session = { ...session, priming: { ...session.priming, calculation } };
      }
      if (!session) batch.carbonations.splice(index, 1);
      else if (index < 0) batch.carbonations.push(structuredClone(session));
      else batch.carbonations[index] = structuredClone(session);
      batch.revision++;
      const snapshot = carbonationSnapshot(msg.batch_id);
      const held = holdCarbonationAck;
      if (held) {
        await held.promise;
        carbonationAckCount++;
      }
      return snapshot;
    }
    case "brewery/carbonation/calculate":
      if (!primingVisual) throw Error(msg.type);
      return msg.temperature_c === 20 && msg.target_vols === 2.4
        ? { recommended_pressure_bar: 1.8741494354769326 }
        : {};
    case "brewery/carbonation/priming_preview":
      if (!primingVisual) throw Error(msg.type);
      if (heldPrimingPreview && !heldPrimingPreview.claimed) {
        heldPrimingPreview.claimed = true;
        return heldPrimingPreview.promise;
      }
      if (primingPrecision)
        return matchesPrecisionPriming(msg)
          ? precisionPrimingResult
          : { model: "priming-v1", reason: "missing_inputs" };
      return msg.priming.source === "atmospheric" &&
        msg.priming.temperature_c === 20 &&
        msg.priming.source_at &&
        msg.volume_l === 15 &&
        msg.target_vols === 2.4
        ? {
            model: "priming-v1",
            residual_vols: 0.8422111503247287,
            mass_g: 103.5880436795848,
            limited_estimate: true,
          }
        : { model: "priming-v1", reason: "missing_inputs" };
    case "brewery/batches/confirm_process":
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
      if (msg.expected_recipe_revision !== extractRecipeRevision)
        throw { code: "planning_conflict" };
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
    case "brewery/batches/patch_cooling":
      if (!params.has("waitingFeedback") || msg.expected_revision !== waterRevision)
        throw { code: "planning_conflict" };
      if (coolingReply) {
        const reply = coolingReply;
        await reply.promise;
        if (coolingReply === reply) coolingReply = undefined;
      }
      usePrechiller = msg.changes.use_prechiller;
      return { revision: ++waterRevision, batch: { id: msg.batch_id } };
    case "brewery/batches/get":
      if (heldPreparationRead) {
        const { enabled } = heldPreparationRead;
        heldPreparationRead = undefined;
        await new Promise((resolve) => {
          window.fixture.releasePreparationRead = () => {
            delete window.fixture.releasePreparationRead;
            preparationIce = enabled;
            preparationRevision++;
            resolve();
          };
        });
      }
      if (hopEditorQa && window.fixture.holdHopRead) await window.fixture.holdHopRead.promise;
      const rangeReadback = structuredClone(savedRangePlan ?? initialRangePlan);
      if (assignedRange && savedRangePlan) window.fixture.rangeReadback = rangeReadback;
      if (startedHopBatch) return structuredClone(startedHopBatch);
      if (waterPlanning) return waterBatch();
      if (failBatchRead) {
        failBatchRead = false;
        throw { code: "unauthorized" };
      }
      return {
        batch: {
          id: hopReport || carbonationActions ? msg.batch_id : "batch-1",
          ...(carbonationActions && {
            carbonations: carbonationSnapshot(msg.batch_id).batch.carbonations,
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
                  recipe: scaledNotesRecipe ?? recipe,
                  planned_at: date,
                  ...(!params.has("missingExportStart") && { started_at: startedAt }),
                  journal: params.has("fermentationPortion")
                    ? [
                        {
                          id: "fixture-direct-preparation",
                          type: "fermenter_preparation",
                          stage: "prepare_in_fermenter",
                          name:
                            language === "ru"
                              ? "Ферментер с длинным названием"
                              : "Fermenter with a long name",
                          measured_volume: { value: 12, unit: "l" },
                        },
                      ]
                    : batchStatus === "cancelled" ||
                        ((exportDates || params.has("preparedFermentation")) &&
                          batchStatus === "completed")
                      ? [
                          ...(params.has("preparedFermentation")
                            ? [{ type: "transfer", fermentation_batch_id: "synthetic-request" }]
                            : []),
                          { type: "transition", to: batchStatus, occurred_at: endedAt },
                        ]
                      : [],
                },
        },
        revision: batchShopping
          ? preparationRevision
          : extractPlanning || meadPlanning
            ? extractRevision
            : savedRangePlan
              ? 6
              : 5,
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
        ...(hopRange && {
          effective_recipe:
            assignedRange && rangeReadback
              ? {
                  ...recipe,
                  beerjson: {
                    ...recipe.beerjson,
                    ingredients: {
                      ...recipe.beerjson.ingredients,
                      hop_additions: rangeRows.map(({ original }, index) => {
                        const dose = rangeReadback.additions[index];
                        return {
                          ...original,
                          name: dose.variety,
                          amount: { unit: "g", value: dose.grams },
                        };
                      }),
                    },
                  },
                }
              : recipe,
          recipe_revision: 1,
          hop_editor_rows: assignedRange
            ? rangeRows.map(({ original, correctable }, index) => ({
                original,
                correctable,
                dose: rangeReadback.additions[index],
              }))
            : [{ original: rangeHop, dose: rangeDose, correctable: true }],
          hop_plan_status: savedRangePlan ? "current" : "recipe",
          ...(savedRangePlan?.forecast && {
            effective_hop_ibu: 22.8,
            ...(savedRangePlan.forecast.range && {
              effective_hop_range: savedRangePlan.forecast.range,
            }),
          }),
        }),
        recipe_name: recipe.beerjson.name,
        completed_brew: batchStatus === "completed",
        ...(notesBeforeStart &&
          !params.has("notesUnavailable") && {
            effective_recipe: scaledNotesRecipe,
          }),
        ...(batchStatus === "planned" && {
          ...(notesMode && { effective_recipe: scaledNotesRecipe }),
          ...(!notesMode && numericEditors && { effective_recipe: recipe }),
          ...(batchShopping && { diagnostics: [] }),
          ...((buttonStyles || batchShopping) && {
            recipe_revision: 1,
            water_plan_status: "manual",
            preparation_tasks: [
              ...(preparationIce
                ? [{ kind: "freeze_prechiller_ice", recipe_name: "Dry stout" }]
                : []),
              { kind: "collect_ro_water", recipe_name: "Dry stout", water_l: 26.125 },
            ],
          }),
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
    case "brewery/brews/get":
      if (brewHopRefinement && rejectHopRead) {
        rejectHopRead = false;
        throw Error("Read failed");
      }
      return readBrewState(msg.batch_id);
    case "brewery/brews/preview_gravity_raise":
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
    case "brewery/brews/calculate_hop_refinement":
      if (!brewHopRefinement || msg.expected_revision !== state.revision) throw Error(msg.type);
      return {
        batch_id: state.batch_id,
        revision: state.revision,
        basis: brewHopBasis,
        current: {
          status: "available",
          ibu_42: hopForecasts?.current ?? (state.hop_correction ? 24.9 : 25.3),
        },
        current_grams: state.hop_refinement.rows.map((row) => row.grams),
        target_ibu_42: state.hop_refinement.target_ibu_42,
        ...(noHopProposal
          ? { reason: "unreachable" }
          : {
              proposal_id: "native-refinement",
              proposed_grams: [35, 12.34],
              proposed_ibu_42: hopForecasts?.proposed ?? 26.1,
            }),
      };
    case "brewery/brews/apply_hop_refinement":
    case "brewery/brews/reset_hop_refinement": {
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
              rows: state.hop_refinement.rows.map((row) =>
                row.index === 0 ? { ...row, grams: apply ? 35 : 31.5 } : row,
              ),
            };
            state.hop_correction = apply
              ? {
                  proposal_id: msg.proposal_id,
                  forecast: { baseline_ibu: 26.1 },
                }
              : undefined;
          }
          publish(state);
          resolve({ outcome: conflict ? "revision_conflict" : "applied", state });
        };
      });
    }
    case "brewery/brews/calculate_factual_ibu":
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
    case "brewery/brews/report": {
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
    }
    case "brewery/batches/preview_grain":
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
    case "brewery/recipes/set_water_targets":
      if (!buttonStyles) throw Error(msg.type);
      return new Promise((resolve) => {
        window.acceptWaterTargets = () => {
          recipeWater = { revision: recipeWater.revision + 1, targets: msg.values };
          resolve({ recipe, revision: recipeWater.revision });
        };
      });
    case "brewery/batches/send_preparation":
      if (!buttonStyles && !batchShopping) throw Error(msg.type);
      return new Promise((resolve, reject) => {
        window.rejectPreparation = () => reject({ code: "planning_conflict" });
        window.acceptPreparation = (failed = []) =>
          resolve({
            entity_id: "todo.brewery",
            added: msg.selected.filter((kind) => !failed.includes(kind)),
            failed,
          });
      });
    case "brewery/batches/start":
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
    case "brewery/brews/execute":
      if (measurementStates) {
        if (state === measurementStates.boil && msg.action === "measure_end_sample") {
          state = measurementStates.sampleSaved;
        } else if (state === measurementStates.cooling && msg.action === "observe_wort") {
          state = measurementStates.coolingSaved;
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
      if (blockerScenario && msg.action === "finish_brew") {
        return {
          outcome: "confirmation_required",
          state,
          skipped_actions: ["measure_residual"],
        };
      }
    // Fall through to the existing deferred mutation fixture.
    case "brewery/brews/delete_entry":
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
                        occurred_at: date,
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
    case "brewery/recipes/reimport": {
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
    }
    case "brewery/recipes/get":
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
    case "brewery/recipes/preview":
      if (!params.has("spacingImport")) throw new Error("Unexpected recipe preview");
      return [
        { position: 0, name: "One" },
        { position: 1, name: "Two" },
      ];
    case "brewery/recipes/diagnose_water_targets":
      return {};

    case "brewery/batches/export":
    case "brewery/recipes/export":
      return new Promise((resolve, reject) => {
        window.refuse = () => reject({ code: "unauthorized" });
        window.accept = () => resolve({ name: "Dry stout", document: "{}" });
      });
    case "brewery/brews/fermentation":
      if (buttonStyles && msg.action === "status") return { status: "new" };
      if (buttonStyles && msg.action === "open") {
        return new Promise((resolve) => {
          window.acceptFermentation = () => resolve({ status: "unavailable" });
        });
      }
      throw Error(msg.type);
    case "fermentation/batches":
      if (buttonStyles) {
        return {
          batches: [
            {
              id: "fixture-fermentation",
              device: "fixture-device",
              start: null,
              end: null,
              roles: {},
            },
          ],
        };
      }
      throw Error(msg.type);
    case "config/entity_registry/list":
      return batchShopping
        ? [{ entity_id: "todo.groceries", platform: "shopping_list", disabled_by: null }]
        : [];
    case "call_service":
      if (batchShopping && msg.domain === "todo" && msg.service === "add_item") {
        if (window.rejectNextShopping) {
          window.rejectNextShopping = false;
          throw { code: "service_exception" };
        }
        if (window.holdShopping) {
          return new Promise((resolve) => {
            window.acceptShopping = () => resolve({});
          });
        }
        return {};
      }
      throw Error(msg.type);
    default:
      throw Error(msg.type);
  }
};
if (startHop !== null) window.fixture.request = callWS;
const el = document.createElement(
  params.has("managePassports") ? "brewery-hop-packages-card" : "brewery-card",
);
el.setConfig({});
if (assignedRange) el.layout = "masonry";
else if (!params.has("ordinaryCard")) el.layout = "panel";
if (blockerScenario || (brewHopRefinement && params.has("large"))) {
  el.style.fontSize = "28px";
  el.style.setProperty("--ha-font-size-m", "28px");
}
if (buttonStyles) {
  // Load the focus declarations verbatim from the pinned HA frontend bundle.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(await fetch("./ha-focus.css").then((response) => response.text()));
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}
if (numericEditors || buttonStyles) {
  const size = params.get("size");
  el.style.fontSize = `${size}px`;
  el.style.setProperty("--ha-font-size-m", `${size}px`);
  el.style.setProperty("--disabled-text-color", params.has("dark") ? "#999" : "#767676");
}
el.preview = false;
const client = {
  callWS,
  connection,
  language,
  ...(batchShopping && { states: { "todo.groceries": { state: "0" } } }),
  user: {
    ...((waterPlanning || carbonationActions || batchShopping || params.has("batchNavigation")) && {
      id: "fixture-user",
    }),
    is_admin: !hopReport && !params.has("viewer"),
  },
  config: { time_zone: timeZone },
  themes: { darkMode: params.has("dark") },
};
el.hass = client;
if (params.has("coldPassportPicker")) {
  window.fixture.holdPassportUpdate = () => {
    passportUpdateReply = Promise.withResolvers();
    window.fixture.finishPassportUpdate = passportUpdateReply.resolve;
  };
}
if (params.has("coldPassport")) {
  window.fixture.setPassportLanguage = (language) => {
    el.hass = { ...client, language };
  };
}
if (regionalClock) {
  window.fixture.setHopClock = (time_format) => {
    el.hass = {
      ...client,
      config: { time_zone: "UTC" },
      locale: { number_format: "language", time_format },
    };
  };
}
if (hopRange) {
  window.fixture.updateHopHass = (state) => {
    el.hass = { ...client, states: { "sensor.unrelated": { state: String(state) } } };
  };
}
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
window.fixture.environment = () => ({
  language: client.language,
  dark: client.themes.darkMode,
  zone: client.config.time_zone,
});
document.querySelector("main").append(el);
el.addEventListener("show-dialog", async ({ detail }) => {
  await detail.dialogImport();
  const dialog = document.createElement(detail.dialogTag);
  dialog.params = detail.dialogParams;
  if (params.has("passportDeletion") && detail.dialogTag === "brewery-delete-dialog") {
    const previous = history.state;
    const back = () => {
      if (history.state?.dialog !== detail.dialogTag) dialog.closeDialog();
    };
    history.pushState({ ...previous, dialog: detail.dialogTag }, "");
    window.addEventListener("popstate", back);
    dialog.addEventListener(
      "dialog-closed",
      () => {
        window.removeEventListener("popstate", back);
        if (history.state?.dialog === detail.dialogTag) history.back();
      },
      { once: true },
    );
  }
  document.body.append(dialog);
  if (carbonationActions && detail.dialogTag === "brewery-delete-dialog") {
    dialog.shadowRoot.querySelector("ha-dialog").addEventListener(
      "after-show",
      () => {
        dialog.setAttribute("data-after-show", "");
      },
      { once: true },
    );
  }
});
