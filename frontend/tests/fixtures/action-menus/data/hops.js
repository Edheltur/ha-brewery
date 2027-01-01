import { params, recipe } from "./scenario.js";
const hopGallery = params.get("hopGallery");
let outdatedGallery = hopGallery === "outdated";
const galleryRange = { bounds: { lower_ibu: 21.3, upper_ibu: 23.8 }, coverage: "27/27" };
const hopPassport = params.has("hopPassport");
export const hopRange = params.has("hopRange") || hopPassport;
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
      purchased: { precision: "day", value: "2026-12-14", source: "reported" },
      growing_origin: { country_code: "DE" },
      retail_storage: { temperature_c: 4 },
      home_storage: { packaging: "air" },
    },
  },
};
const passportCandidates = [
  ["magnum", "Magnum", ["Allemagne"], 13],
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
if (params.has("emptyHopPackages")) passportRows = [];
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

export const rangeHop = {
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
const unknownRangeF = params.has("unknownRangeF") || hopGallery === "unknown-aging";
const rangeBasis = { scale: 1, conditions: missingHopInputs ? {} : { chiller_type: "plate" } };
export const startHop = params.get("staleHopStart");
export const startHopPlan = {
  additions: [{ recipe_addition_index: 0, variety: "Magnum", grams: 31.5 }],
  packages: {},
};
export const assignedRange = params.has("assignedHopRange");
const noHopPackages = params.has("noHopPackages");
export const hopEditorQa = params.has("hopEditorQa") || noHopPackages;
const compactProposal = hopGallery === "recommendation" || params.has("fixedHopDose");
const proposalGrams = compactProposal ? 20.3 : 35;
const rangeRows = [
  [
    hopEditorQa || hopGallery || compactProposal
      ? "Magnum"
      : "Magnum · Northern growing region with a long package description",
    noHopPackages ? 16 : compactProposal ? 20 : hopEditorQa ? 32.06521739130434 : 31.5,
    "e2f765c2-8732-44c8-be52-70738d619bb1",
    "day",
    "2026-11-15",
    "2026-12-01",
    0.9773345336599928,
  ],
  [
    hopEditorQa || hopGallery || compactProposal
      ? "East Kent Golding"
      : "East Kent Golding · Long English retail label for the aroma addition",
    noHopPackages ? 12 : 15,
    "4ea490ce-d719-4965-960c-4c811d8fbb03",
    "day",
    "2026-11-15",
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
function currentRangePackages(additions) {
  if (!hopEditorQa) return structuredClone(rangePackages);
  return Object.fromEntries(
    additions.flatMap(({ package_id }) => {
      const known = rangePackages[package_id];
      const passport = passportRows.find(({ package: { id } }) => id === package_id)?.package;
      const snapshot = known ?? (passport && { ...rangeRows[0].snapshot, passport });
      return snapshot ? [[package_id, structuredClone(snapshot)]] : [];
    }),
  );
}
export const initialRangePlan = assignedRange
  ? { additions: rangeRows.map(({ dose }) => dose), packages: rangePackages }
  : undefined;
export let savedRangePlan =
  hopGallery === "saved" || hopGallery === "outdated"
    ? {
        ...initialRangePlan,
        basis: rangeBasis,
        target_ibu: 36.1,
        forecast: {
          baseline_ibu: 22.8,
          model_version: "smph-1",
          range: { ...galleryRange.bounds, coverage: galleryRange.coverage },
        },
      }
    : undefined;
export let hopPlanRevision = 5;
let rangeComparison;
let rangeConfirmation;
let passportListReply;
let passportUpdateReply;
let passportPreviewReply;

export function configureHopRecipe() {
  if (startHop !== null) {
    recipe.beerjson.ingredients.hop_additions = [
      { ...rangeHop, name: "Magnum", amount: { value: 24, unit: "g" } },
    ];
  }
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
}
export function installPassportControls() {
  if (hopPassport) {
    window.fixture.holdPassportPreview = () => {
      passportPreviewReply = Promise.withResolvers();
      window.fixture.finishPassportPreview = passportPreviewReply.resolve;
    };
  }
  if (params.has("waitingFeedback")) {
    window.fixture.holdPassportList = () => {
      passportListReply = Promise.withResolvers();
    };
    window.fixture.finishPassportList = (refuse) => passportListReply.resolve(refuse);
  }
  if (params.has("coldPassportPicker")) {
    window.fixture.holdPassportUpdate = () => {
      passportUpdateReply = Promise.withResolvers();
      window.fixture.finishPassportUpdate = passportUpdateReply.resolve;
    };
  }
}
export function hopPlanningFields(rangeReadback) {
  return {
    ...(hopRange && {
      effective_recipe:
        assignedRange && rangeReadback && !outdatedGallery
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
      hop_plan_status: outdatedGallery ? "outdated" : savedRangePlan ? "current" : "recipe",
      ...(outdatedGallery && { hop_plan_outdated: true }),
      ...(savedRangePlan?.forecast &&
        !outdatedGallery && {
          effective_hop_ibu: savedRangePlan.forecast.baseline_ibu,
          ...(savedRangePlan.forecast.range && {
            effective_hop_range: savedRangePlan.forecast.range,
          }),
        }),
    }),
  };
}
function limitSceneInputs() {
  const { batch_size, ingredients } = recipe.beerjson;
  const recipeGrams = ingredients.hop_additions[0].amount.value;
  const { scale } = rangeBasis;
  return { recipeGrams, scale, batchLiters: batch_size.value };
}

let previewSequence = 0;

async function calculateHops(msg) {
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
  const target = {
    status: "available",
    ibu_42: noHopPackages ? 15.8 : compactProposal ? 16.3 : 36.1,
  };
  const limitInputs = hopGallery === "limit" ? limitSceneInputs() : undefined;
  const limitGrams = limitInputs
    ? limitInputs.recipeGrams * limitInputs.scale + limitInputs.batchLiters
    : undefined;
  const appliedProposal = msg.additions[0]?.grams === (limitGrams ?? proposalGrams);
  const current =
    unknownRangeF || hasMissingInputs || missingPackage
      ? missing
      : {
          status: "available",
          ibu_42: appliedProposal
            ? hopGallery === "limit"
              ? 26.4
              : compactProposal
                ? 16.2
                : 25.4
            : compactProposal
              ? 16
              : 22.8,
        };
  const original =
    unknownRangeF || hasMissingInputs || missingPackage
      ? missing
      : { status: "available", ibu_42: 20.5 };
  const result = {
    batch_id: msg.batch_id,
    batch_revision: hopPlanRevision,
    recipe_revision: 1,
    model: changedDose ? "smph-refresh" : "smph-1",
    draft: {
      basis: rangeBasis,
      additions: msg.additions,
      packages: currentRangePackages(msg.additions),
      ...((missingHopInputs || hopEditorQa || hopGallery || compactProposal) && {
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
      grams: msg.additions.map(({ grams }, index) =>
        index === 0 ? (hopGallery === "limit" ? 31.8 : proposalGrams) : grams,
      ),
      status: "confirmed",
      factor: limitInputs
        ? 31.8 / (limitInputs.recipeGrams * limitInputs.scale)
        : proposalGrams / 20,
      scenario_forecast: target,
      forecast: unknownRangeF ? missing : { status: "available", ibu_42: 25.4 },
    };
    rangeComparison = {
      id: "search-comparison",
      additions,
      label,
      aged: unknownRangeF
        ? { ...label, status: "missing_input", factor: null, scenario_forecast: label.forecast }
        : label,
    };
  } else {
    rangeComparison = comparison ? { ...comparison, id: "range-comparison" } : undefined;
  }
  if (rangeComparison) {
    const { id, label, aged } = rangeComparison;
    Object.assign(result, { comparison_id: id, label, aged });
  }
  if (search) {
    const label = rangeComparison?.label;
    result.recommendation =
      label?.status === "confirmed"
        ? {
            status: unknownRangeF ? "conditional" : "confirmed",
            basis: "label",
            grams: label.grams,
            label_forecast: label.scenario_forecast,
            ...(unknownRangeF ? { reason: "missing_input" } : { actual_forecast: label.forecast }),
          }
        : { status: "unavailable", reason: "missing_input" };
    if (label?.status === "confirmed" && !unknownRangeF) result.direction = "neutral";
    if (limitInputs && limitGrams !== undefined && label && result.recommendation?.grams) {
      const aged = {
        ...label,
        factor: limitGrams / (limitInputs.recipeGrams * limitInputs.scale),
        status: "unreachable",
        improved_at_limit: true,
        grams: [limitGrams, ...label.grams.slice(1)],
        forecast: { status: "available", ibu_42: 26.4 },
        scenario_forecast: { status: "available", ibu_42: 26.4 },
      };
      result.aged = aged;
      result.direction = "increase";
      result.limit_grams = limitGrams;
      window.fixture.hopLimitInputs = limitInputs;
      result.recommendation = {
        status: "at_limit",
        basis: "aged",
        grams: aged.grams,
        actual_forecast: aged.forecast,
        residual_ibu: aged.forecast.ibu_42 - target.ibu_42,
      };
    }
  }
  rangeConfirmation =
    current.status === "available"
      ? {
          id:
            search || expanded ? (rangeComparison?.id ?? "search") : `preview:${++previewSequence}`,
          additions,
          ibu: current.ibu_42,
        }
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
  if (noHopPackages && !search && !expanded) {
    const unavailable = { coverage: "0/?", reason: "missing_input" };
    result.scenario_ranges = { current: unavailable, original: unavailable };
  }
  if (rangeConfirmation && result.scenario_ranges) {
    const { bounds, coverage, reason } = result.scenario_ranges.current;
    rangeConfirmation.range = { ...bounds, coverage, ...(reason && { reason }) };
  }
  if (search) window.fixture.hopSearch = structuredClone(result);
  window.fixture.hopCalculation = structuredClone(result);
  return result;
}

const passportSubscribers = new Set();

export function subscribePassports(receive) {
  passportSubscribers.add(receive);
  void hopHandlers["brewery/hop_packages/list"]({ type: "brewery/hop_packages/list" }).then(
    (packages) => {
      if (passportSubscribers.has(receive)) receive({ packages, error: null });
    },
    ({ code }) => {
      if (passportSubscribers.has(receive)) receive({ packages: null, error: code });
    },
  );
  return async () => {
    passportSubscribers.delete(receive);
  };
}

function publishPassports() {
  for (const receive of passportSubscribers)
    receive({ packages: structuredClone(passportRows), error: null });
}

export const hopHandlers = {
  async "brewery/hop_packages/list"(msg) {
    if (!hopPassport && !hopEditorQa) throw Error(msg.type);
    if (passportListReply) {
      const reply = passportListReply;
      const outcome = await reply.promise;
      if (outcome === "empty") return [];
      if (outcome) throw { code: "unauthorized" };
    }
    return structuredClone(passportRows);
  },
  "brewery/hop_packages/delete"(msg) {
    if (!params.has("passportDeletion")) throw Error(msg.type);
    const old = passportRows.find(({ package: passport }) => passport.id === msg.package_id);
    if (!old || msg.expected_revision !== old.revision) throw Error("revision_conflict");
    passportRows = passportRows.filter((row) => row !== old);
    publishPassports();
    return null;
  },
  "brewery/hop_packages/search"(msg) {
    if (!hopPassport) throw Error(msg.type);
    return structuredClone(
      passportCandidates.filter(({ name }) => name.toLowerCase().includes(msg.name.toLowerCase())),
    );
  },
  async "brewery/hop_packages/preview"(msg) {
    if (!hopPassport && !hopEditorQa) throw Error(msg.type);
    let outcome;
    if (passportPreviewReply) {
      const held = passportPreviewReply;
      passportPreviewReply = undefined;
      outcome = await held.promise;
      if (outcome === "refuse") throw Error("preview refused");
    }
    return {
      evaluated_on: "2026-12-28",
      aging_version: "garetz-1/purchase-day-1",
      aging: {
        start: "2025-11-15",
        retail: "2026-11-15",
        purchase: msg.facts.purchased?.value ?? "2026-12-14",
        reported_intervals: msg.facts.retail_repacked ? [{ fact: "retail_repacked" }] : [],
        period_days: [365, 29, 14],
        factor: outcome ?? 0.96,
        remaining_aa: 0.134,
      },
    };
  },
  "brewery/hop_packages/create"(msg) {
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
    publishPassports();
    return structuredClone(row);
  },
  async "brewery/hop_packages/update"(msg) {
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
    publishPassports();
    return structuredClone(row);
  },
  "brewery/batches/preview_hop_calculation": calculateHops,
  "brewery/batches/search_hop_calculation": calculateHops,
  async "brewery/batches/calculate_current_hop_range"(msg) {
    const preview = rangeConfirmation;
    if (!preview || preview.id !== msg.preview_id || preview.id === "search-comparison") {
      throw { code: "hop_confirmation_stale" };
    }
    if (hopGallery === "retry" && !window.fixture.rangeRetried) {
      window.fixture.rangeRetried = true;
      throw { code: "hop_calculation_timeout" };
    }
    if (!hopGallery || hopGallery === "updating") {
      await new Promise((resolve) => (window.fixture.finishRange = resolve));
    }
    const bounds = compactProposal
      ? preview.ibu === 16.2
        ? { lower_ibu: 16.1, upper_ibu: 16.4 }
        : { lower_ibu: 15.9, upper_ibu: 16.2 }
      : hopGallery === "limit" && preview.ibu === 26.4
        ? { lower_ibu: 25.6, upper_ibu: 27.1 }
        : undefined;
    const current =
      window.fixture.hopCalculation.current.status !== "available"
        ? { coverage: "0/?", reason: "missing_input" }
        : hopGallery && hopGallery !== "partial-range"
          ? { ...galleryRange, ...(bounds && { bounds }) }
          : { bounds: bounds ?? rangeBounds, coverage: "3/27", reason: "budget" };
    if (preview === rangeConfirmation && current.bounds) {
      preview.range = {
        ...current.bounds,
        coverage: current.coverage,
        ...(current.reason && { reason: current.reason }),
      };
      if (hopGallery === "limit")
        window.fixture.hopLimitRange = { ...current, preview_id: msg.preview_id };
      preview.rangeId = `result:${msg.request_id}`;
      return { current, range_id: preview.rangeId };
    }
    return { current };
  },
  "brewery/batches/cancel_hop_range"() {
    return {};
  },
  "brewery/batches/range_hop_calculation": calculateHops,
  "brewery/batches/save_hop_plan"(msg) {
    if (
      !hopRange ||
      (unknownRangeF || (hopEditorQa && !rangeConfirmation)
        ? "confirmation_id" in msg
        : rangeConfirmation?.id !== msg.confirmation_id ||
          rangeConfirmation.additions !== JSON.stringify(msg.additions))
    )
      throw Error(msg.type);
    savedRangePlan = {
      additions: structuredClone(msg.additions),
      packages: currentRangePackages(msg.additions),
      basis: rangeBasis,
      ...(!unknownRangeF &&
        rangeConfirmation && {
          target_ibu: compactProposal ? 16.3 : 36.1,
          forecast: {
            baseline_ibu: rangeConfirmation.ibu,
            ...(rangeConfirmation.rangeId === msg.range_id &&
              rangeConfirmation.range && {
                range: rangeConfirmation.range,
              }),
            model_version: "smph-1",
          },
        }),
    };
    outdatedGallery = false;
    return {
      batch: { id: "batch-1", hop_plan: structuredClone(savedRangePlan) },
      revision: ++hopPlanRevision,
    };
  },
};
