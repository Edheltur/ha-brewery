// @vitest-environment happy-dom
import { PassportSubscription } from "../fixtures/passport-subscription";
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type HaCheckbox,
  type ExpansionPanel,
} from "../fixtures/brewery-card";
import {
  batchCreateForm,
  coolingSchema,
  mountCatalog,
  recipeEntry,
  selectMenuItem,
  stout,
  waterEditor,
} from "../fixtures/brewery-card-helpers";
import { brewSnapshot, brewReport, completedBrewWithNote } from "../fixtures/brew-snapshots";
import {
  names,
  planningSchema,
  mashPhFields,
  mashPhDefaults,
  noGrainPreview,
  openPlanFromCatalog,
  planningReviewFixture,
} from "../fixtures/batch-planning";

installBreweryCardFixture();

function changeSelector(element: HTMLElement, value: string | boolean | string[]) {
  element.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
}

it("requires an explicit recipe choice before starting with a stale hop plan", async () => {
  const plan = planningReviewFixture("stale-hop-plan", "stale-hop-plan");
  plan.state.canStart = true;
  plan.state.hopPlanOutdated = true;
  await plan.open(false);
  await waitForUi(() => expect(plan.button("Start brew")).toBeTruthy());
  plan.button("Start brew")!.click();
  const fallback = () => plan.input(".use-recipe-hops");
  await waitForUi(() => expect(fallback()).toBeTruthy());
  expect(plan.confirm()).toHaveProperty("disabled", true);
  expect(plan.requests("brewery/batches/start")).toHaveLength(0);

  fallback().click();
  await waitForUi(() => expect(plan.confirm()).toHaveProperty("disabled", false));
  plan.confirm().click();
  await waitForUi(() =>
    expect(plan.requests("brewery/batches/start")).toEqual([
      {
        type: "brewery/batches/start",
        batch_id: "stale-hop-plan",
        expected_revision: 10,
        expected_recipe_revision: 1,
        instruments: [],
        use_recipe_hops: true,
      },
    ]),
  );
});

const hopPlanScenarios = [
  "other plan",
  "same plan",
  "HA state churn",
  "independent label and limited aged columns",
  "equal confirmed neutral doses",
  "zero and unsupported measures",
  "exact forecast after lost ACK",
  "same unavailable range after lost ACK",
  "different unavailable range reason after lost ACK",
  "absent rather than accepted unavailable range after lost ACK",
  "neutral lower edge after lost ACK",
  "neutral upper edge after lost ACK",
  "improving cap after lost ACK",
  "unimproved cap after lost ACK",
  "manual fallback after lost ACK",
  "lost read",
  "read conflict",
  "manual save during a stale preview",
  "colliding package assignments",
  "one assignment with distinct same-name packages",
  "different pinned aging after lost ACK",
  "same pinned aging after lost ACK",
  "live selection pinned by another writer",
  "pinned passport revised by another writer",
  "unpreviewed first pin on a later day after lost ACK",
  "unpreviewed first pin on the same day after lost ACK",
  "previewed first pin on the HA day after lost ACK",
  "previewed first pin with a mismatching ACK and readback",
  "pinned aging after reschedule and lost ACK",
] as const;

for (const scenario of hopPlanScenarios) {
  it(
    `reconciles a manual hop plan against ${scenario}`,
    scenario === "HA state churn" ? { timeout: 15_000 } : {},
    () => checkHopPlan(scenario),
  );
}

async function checkHopPlan(scenario: (typeof hopPlanScenarios)[number]) {
  const mixed = scenario === "independent label and limited aged columns";
  const neutralEqual = scenario === "equal confirmed neutral doses";
  const unsupported = scenario === "zero and unsupported measures";
  let agedOutcome:
    | "limit"
    | "unconfirmed"
    | "decrease"
    | "label-only"
    | "unchanged-cap"
    | "reserve-increase"
    | "reserve-neutral" = "limit";
  let distinctLabelRange = false;
  let rangeError: string | undefined;
  let failSearch = false;
  const readConflict = scenario === "read conflict";
  const collisions = scenario === "colliding package assignments";
  const sameNamePackages = scenario === "one assignment with distinct same-name packages";
  let conflictOnPreview = readConflict;
  const manualRace = scenario === "manual save during a stale preview";
  const oldPreview = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  let oldPreviewSettled = false;
  let dateMoved = false;
  let incompatible = false;
  const neutral = scenario.startsWith("neutral");
  const cap = scenario.includes("cap after");
  const improves = scenario === "improving cap after lost ACK";
  const stateChurn = scenario === "HA state churn";
  const exact =
    scenario === "exact forecast after lost ACK" ||
    scenario.includes("unavailable range") ||
    neutral ||
    neutralEqual ||
    cap ||
    stateChurn ||
    mixed ||
    unsupported;
  const manualFallback = scenario === "manual fallback after lost ACK";
  const appliedGrams = 20.04321;
  const socket = new PassportSubscription();
  let switchUserRead: (() => void) | undefined;
  let holdUserRead = false;
  let staleUserRead = false;
  let staleAck = false;
  let agingRequestCount = 0;
  const delayedRead = scenario === "exact forecast after lost ACK";
  const unavailableRange = scenario.includes("unavailable range");
  const bounds = { lower_ibu: 22.8, upper_ibu: 22.8, coverage: "1/27" };
  const unknownCoverage = scenario === "same unavailable range after lost ACK";
  const expectedRange = unavailableRange
    ? { coverage: unknownCoverage ? "0/?" : "0/27", reason: "budget" }
    : { ...bounds, reason: "budget" };
  const hasRange = delayedRead || unavailableRange;
  let releaseRead: (() => void) | undefined;
  let releaseSearch: (() => void) | undefined;
  let releaseRange: (() => void) | undefined;
  let releasePreview: (() => void) | undefined;
  let holdPreview = stateChurn;
  let recipeRevision = 1;
  const previewFirstPin = scenario.startsWith("previewed first pin");
  const partialAckMismatch = scenario === "previewed first pin with a mismatching ACK and readback";
  const withPreview = scenario === "pinned aging after reschedule and lost ACK";
  const firstPin = scenario.includes("first pin") || withPreview;
  const planned_at = firstPin ? "2026-07-12T21:30:00Z" : "2026-12-10T12:15:00Z";
  const localPlannedAt = firstPin ? "2026-07-13T02:30:00" : planned_at.slice(0, 19);
  const localMovedAt = "2026-07-21T02:30:00";
  const original = {
    name: "Cascade",
    amount: { value: 20, unit: "g" },
    alpha_acid: { value: 6, unit: "%" },
    timing: {
      use: "add_to_boil",
      time: { value: 60, unit: "min" },
      ...(unsupported && { step: 2 }),
    },
  };
  const changedPin = scenario === "pinned passport revised by another writer";
  const liveSelection = scenario === "live selection pinned by another writer" || changedPin;
  const lostAck = !firstPin && scenario.endsWith("after lost ACK");
  if (stateChurn) original.name = "Magnum";
  const ekg = {
    ...original,
    name: mixed ? original.name : "East Kent Golding",
    amount: unsupported ? { value: 2, unit: "ml" } : { value: 15, unit: "g" },
    timing: {
      ...original.timing,
      time: { value: 10, unit: "min" },
      ...(unsupported && {
        use: "add_to_mash",
        step: 1,
        duration: { value: 5, unit: "min" },
        continuous: true,
      }),
    },
  };
  const id =
    stateChurn || liveSelection || collisions
      ? "e2f765c2-8732-44c8-be52-70738d619bb1"
      : previewFirstPin
        ? "9271748f-91d1-4578-84cf-cfbf4639d608"
        : "hop-package";
  const ekgId = "4ea490ce-d719-4965-960c-4c811d8fbb03";
  const passport = {
    id,
    facts: {
      name: original.name,
      declared_aa_pct: neutralEqual ? original.alpha_acid.value : 9,
      ...(previewFirstPin && {
        observed_on: "2026-07-12",
        form: { kind: "pellet", source: "reported" },
        industrial_packed: { precision: "month", value: "2026-05", source: "reported" },
      }),
      ...(changedPin && {
        harvest_year: { value: 2024, source: "reported" },
        growing_origin: { country_code: "US" },
        retail_repacked: { precision: "month", value: "2026-10" },
      }),
      purchased: {
        precision: "day",
        value: firstPin ? "2026-06-15" : "2026-11-15",
        ...(previewFirstPin && { source: "reported" }),
      },
    },
  };
  const identicalPassports = ["1", "2", "3"].map((digit) => ({
    ...passport,
    id: `${digit}474fa11-a72c-4a94-8b2a-0a4864da7a11`,
  }));
  const mixedNamePassports = ["2027-01", "2027-02", "2027-02"].map((purchase, index) => {
    const pack = identicalPassports[index]!;
    return {
      ...pack,
      facts: {
        ...pack.facts,
        harvest_year: { value: 2025, source: "reported" },
        purchased: { precision: "day", value: purchase + "-15", source: "reported" },
      },
    };
  });
  const pinned = {
    passport,
    evaluated_on: withPreview ? "2026-07-11" : "2026-12-01",
    aging: { factor: neutralEqual ? 1 : 0.9773345336599928 },
  };
  const ekgPin = {
    passport: {
      id: ekgId,
      facts: {
        ...passport.facts,
        name: ekg.name,
        purchased: {
          precision: "day",
          value: firstPin ? "2026-06-15" : "2026-11-15",
          source: "reported",
        },
      },
    },
    evaluated_on: withPreview ? "2026-07-12" : "2026-12-02",
    aging: { factor: 0.9803940892907503 },
  };
  const evaluated = { ...pinned, evaluated_on: "2026-07-13" };
  // Exact snapshot from the server aging model for the passport and HA day in this case.
  const firstPinSnapshot = {
    ...evaluated,
    aging_version: "garetz-1/purchase-day-1",
    aging: {
      start: "2026-05-16",
      retail: null,
      start_source: "industrial_date",
      calendar_hemisphere: null,
      purchase: "2026-06-15",
      reported_intervals: [{ fact: "industrial_packed", first: "2026-05-01", last: "2026-05-31" }],
      period_days: [30, 0, 28],
      factor: 0.995103435368192,
      remaining_aa: 0.08955930918313727,
      ba: {
        base: 0.0475,
        alternatives: [0.02, 0.09],
        from_catalog: false,
        reference_conditions_unconfirmed: false,
      },
      loss: { base: 0.25, alternatives: [0.35, 0.4], from_catalog: false },
      exposures: [{ days: 3.0712604624157014, retail_c: null }],
    },
  };
  const refreshedCascade = { ...pinned, evaluated_on: "2026-07-21", aging: { factor: 0.95 } };
  const refreshedEkg = { ...ekgPin, evaluated_on: "2026-07-21", aging: { factor: 0.96 } };
  const laterDay = scenario === "unpreviewed first pin on a later day after lost ACK";
  const dose = {
    ...(lostAck || neutralEqual || stateChurn || mixed || unsupported || changedPin || withPreview
      ? { package_id: id }
      : {}),
    variety: original.name,
    recipe_addition_index: 0,
    grams: unsupported ? 0 : 20,
    in_correction_group: !unsupported,
  };
  const ekgDose = {
    ...dose,
    package_id: unsupported || collisions || previewFirstPin ? undefined : ekgId,
    variety: ekg.name,
    recipe_addition_index: 1,
    ...(unsupported ? { grams: undefined, unsupported_amount: ekg.amount } : { grams: 15 }),
    in_correction_group: false,
  };
  const coldPackages = Object.fromEntries(
    identicalPassports.slice(1).map((pack) => [pack.id, { ...pinned, passport: pack }]),
  );
  const coldDoses = [
    { ...dose, package_id: identicalPassports[1]!.id },
    { ...ekgDose, package_id: identicalPassports[2]!.id, variety: original.name },
  ];
  let initialPins: Partial<Record<string, typeof pinned>> = {
    [id]: pinned,
    ...((stateChurn || mixed) && { [ekgId]: ekgPin }),
  };
  const brew = { recipe_id: "stout", planned_at };
  const batch = { id: "hop-batch", brew };
  const basis = {
    scale: 1,
    conditions: {
      chiller_type: neutral ? "counterflow" : "plate",
      ...(neutral && { expected_kettle_residual_volume: 0.123456 }),
    },
  };
  const forecast = { baseline_ibu: 22.8, model_version: "smph-1", input_basis: "a".repeat(64) };
  const previousForecast = { ...forecast, baseline_ibu: 21, range: expectedRange };
  let saved:
    | {
        additions: (typeof dose | typeof ekgDose)[];
        packages: object;
        basis?: object;
        forecast?: typeof forecast & { range?: typeof expectedRange };
      }
    | undefined = withPreview
    ? {
        additions: [dose, ekgDose],
        packages: { [id]: pinned, [ekgId]: ekgPin },
        forecast: previousForecast,
      }
    : collisions
      ? { additions: coldDoses, packages: coldPackages }
      : lostAck || neutralEqual || stateChurn || changedPin
        ? { additions: stateChurn ? [dose, ekgDose] : [dose], packages: initialPins }
        : undefined;
  let revision = unknownCoverage ? 2 : 1;
  let failRead = false;
  let newPinRevision = previewFirstPin ? 7 : 1;
  let livePassport = passport;
  let releasePreviousRevision: (() => void) | undefined;
  let changedPartialDay = false;
  const partialConfirmation = () => `partial:${firstPinPlan.packages[id]?.evaluated_on}`;
  const newPinRequest = {
    batch_id: batch.id,
    expected_revision: 1,
    expected_recipe_revision: 1,
    package_revisions: { [id]: newPinRevision },
    additions: [
      { ...dose, package_id: id, grams: 31.5 },
      ...(previewFirstPin ? [{ ...ekgDose, package_id: id, variety: original.name }] : []),
    ],
  };
  const firstPinBatchSize = { unit: "l", value: 25 };
  let firstPinPlan = {
    basis: {
      recipe_id: brew.recipe_id,
      additions: previewFirstPin || withPreview ? [original, ekg] : [original],
      scale: 1,
      conditions: { batch_size: firstPinBatchSize },
      version: "1",
    },
    additions: newPinRequest.additions,
    packages: { [id]: firstPinSnapshot },
    unavailable_reason: "manual_plan",
  };
  const callWS = vi.fn(
    async (request: {
      type: string;
      additions?: (typeof dose | typeof ekgDose)[];
      confirmation_id?: string;
      comparison_id?: string;
      package_revisions?: Record<string, number>;
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [
            {
              batch_id: batch.id,
              recipe_id: brew.recipe_id,
              planned_at,
              status: "planned",
              recipe_name: "Dry stout",
            },
          ];
        case "brewery/hop_packages/list":
          return [
            ...(collisions
              ? identicalPassports.map((pack) => ({ package: pack, revision: 1 }))
              : sameNamePackages
                ? mixedNamePassports.map((pack) => ({ package: pack, revision: 1 }))
                : [{ package: livePassport, revision: newPinRevision }]),
            ...(stateChurn ? [{ package: ekgPin.passport, revision: 1 }] : []),
          ];
        case "brewery/batches/preview_grain":
          if (readConflict) throw { code: "planning_conflict" };
          return;
        case "brewery/batches/preview_hop_calculation":
        case "brewery/batches/search_hop_calculation":
        case "brewery/batches/range_hop_calculation": {
          if (sameNamePackages) {
            const selected = mixedNamePassports.find(
              ({ id }) => id === request.additions?.[0]?.package_id,
            );
            const missing = { status: "missing_input" };
            return {
              batch_id: batch.id,
              batch_revision: revision,
              recipe_revision: recipeRevision,
              model: "smph-1",
              target: missing,
              original: missing,
              current: missing,
              draft: {
                additions: request.additions,
                packages: selected
                  ? {
                      [selected.id]: {
                        passport: selected,
                        evaluated_on: "2026-12-10",
                        unavailable_reason: "brew_before_purchase",
                      },
                    }
                  : {},
              },
            };
          }
          if (manualRace && !oldPreviewSettled) {
            await oldPreview.promise;
            oldPreviewSettled = true;
            throw { code: "planning_conflict" };
          }
          if (conflictOnPreview) {
            conflictOnPreview = false;
            revision++;
            if (collisions) {
              const selected = identicalPassports[2]!;
              saved = {
                additions: request.additions!,
                packages: {
                  [selected.id]: {
                    ...pinned,
                    passport: { ...selected, facts: { ...selected.facts, declared_aa_pct: 12 } },
                  },
                },
              };
            }
            throw { code: "planning_conflict" };
          }
          if (previewFirstPin || withPreview || scenario.includes("pinned aging after lost ACK")) {
            const firstAssignment = request.additions?.some((addition) => addition.package_id);
            const draft = previewFirstPin
              ? { ...firstPinPlan, packages: firstAssignment ? firstPinPlan.packages : {} }
              : {
                  ...firstPinPlan,
                  packages: dateMoved
                    ? { [id]: refreshedCascade, [ekgId]: refreshedEkg }
                    : withPreview
                      ? { [id]: pinned, [ekgId]: ekgPin }
                      : { [id]: pinned },
                };
            const oldRange = withPreview && request.type.endsWith("/range_hop_calculation");
            if (oldRange) await new Promise<void>((resolve) => (releaseRange = resolve));
            else if (withPreview) agingRequestCount++;
            if (previewFirstPin && request.package_revisions?.[id] === 8) {
              await new Promise<void>((resolve) => (releasePreviousRevision = resolve));
            }
            const unavailable = { status: "missing_input" };
            return {
              batch_id: batch.id,
              batch_revision: revision,
              recipe_revision: recipeRevision,
              model: "smph-1",
              target: unavailable,
              original: unavailable,
              current: withPreview
                ? {
                    status: "available",
                    ibu_42: oldRange
                      ? 99
                      : dateMoved
                        ? forecast.baseline_ibu
                        : previousForecast.baseline_ibu,
                  }
                : unavailable,
              ...(withPreview && { confirmation_id: "planned-day-preview" }),
              ...(previewFirstPin && firstAssignment && { confirmation_id: partialConfirmation() }),
              draft: { ...draft, additions: request.additions },
            };
          }
          if (firstPin && request.additions?.some((addition) => addition.package_id)) {
            throw { code: laterDay ? "hop_calculation_timeout" : "unknown_error" };
          }
          if (!exact && !manualFallback) return;
          const result = {
            batch_id: batch.id,
            batch_revision: revision,
            recipe_revision: recipeRevision,
            confirmation_id: stateChurn
              ? `preview:${revision}:${recipeRevision}:${request.additions?.[0]?.grams}`
              : String(request.additions?.[0]?.grams),
            model: "smph-1",
            target: { status: "available", ibu_42: 26.4 },
            original: { status: "available", ibu_42: 21.3 },
            current: {
              status: "available",
              ibu_42:
                stateChurn && request.additions?.[0]?.grams === 23
                  ? 33.3
                  : stateChurn && request.additions?.[0]?.grams === 24
                    ? 44.4
                    : mixed
                      ? 22.4
                      : 22.8,
            },
            draft: {
              basis,
              ...(mixed && { author_ibu: { value: { value: 0, unit: "IBU" } } }),
              packages:
                stateChurn && request.additions?.[0]?.grams === 21
                  ? {
                      [id]: { ...pinned, aging: { factor: 1 } },
                      [ekgId]: { ...ekgPin, aging: { factor: 0 } },
                    }
                  : stateChurn && request.additions?.[0]?.grams === 22
                    ? {
                        [id]: { ...pinned, aging: { factor: 0.000001 } },
                        [ekgId]: { ...ekgPin, aging: undefined },
                      }
                    : stateChurn && [23, 24].includes(request.additions?.[0]?.grams ?? 0)
                      ? {
                          ...initialPins,
                          [id]: {
                            ...(initialPins[id] ?? pinned),
                            evaluated_on:
                              request.additions?.[0]?.grams === 23 ? "2026-12-23" : "2026-12-24",
                          },
                        }
                      : initialPins,
              additions: request.additions,
            },
            post_boil_l: stateChurn ? 28.123456789 : 28,
            evaporation_l: stateChurn ? 3.456789 : 3.5,
            ...(exact && { dry_sugar_basis: true }),
          };
          if (unsupported) {
            const unavailable = { status: "missing_input" };
            return {
              ...result,
              confirmation_id: undefined,
              target: unavailable,
              original: unavailable,
              current: unavailable,
            };
          }
          if (mixed && request.additions?.every(({ grams }) => grams === 0))
            result.current.ibu_42 = 0;
          if (manualFallback) {
            if (request.type === "brewery/batches/search_hop_calculation") {
              await new Promise<void>((resolve) => (releaseSearch = resolve));
              if (failSearch) throw new Error("Search transport failed");
            }
            return {
              ...result,
              confirmation_id: undefined,
              target: { status: "missing_input" },
              original: { status: "missing_input" },
              current: { status: "missing_input" },
              missing_inputs: [
                "original_gravity",
                "pre_boil_volume",
                "chiller",
                "extract_contribution",
              ],
            };
          }
          if (request.type === "brewery/batches/preview_hop_calculation") {
            if (neutralEqual) {
              const forecast = { status: "available", ibu_42: 22.4 };
              return { ...result, target: forecast, original: forecast, current: forecast };
            }
            if (holdPreview) {
              holdPreview = false;
              await new Promise<void>((resolve) => (releasePreview = resolve));
            }
            return structuredClone(result);
          }
          if (neutralEqual) {
            const forecast = { status: "available", ibu_42: 22.4 };
            const column = {
              status: "confirmed",
              grams: [20],
              forecast,
              scenario_forecast: forecast,
            };
            const response = {
              ...result,
              target: forecast,
              original: forecast,
              current: forecast,
              comparison_id: "neutral",
              direction: "neutral",
              label: column,
              aged: column,
            };
            if (request.type === "brewery/batches/search_hop_calculation") {
              await new Promise<void>((resolve) => (releaseSearch = resolve));
              return {
                ...response,
                recommendation: {
                  status: "unchanged",
                  basis: "label",
                  grams: [20],
                  actual_forecast: forecast,
                  label_forecast: forecast,
                },
              };
            }
            expect(request.comparison_id).toBe("neutral");
            await new Promise<void>((resolve) => (releaseRange = resolve));
            const range = {
              bounds: { lower_ibu: 21.3, upper_ibu: 23.9, coverage: "9/9" },
              coverage: "9/9",
            };
            return {
              ...response,
              scenario_ranges: {
                current: range,
                original: range,
                label: distinctLabelRange
                  ? { ...range, bounds: { ...range.bounds, upper_ibu: 23.89 } }
                  : range,
                aged: range,
              },
            };
          }
          const comparison = {
            label: {
              status: "confirmed",
              grams: [30.4, 15],
              forecast: { status: "available", ibu_42: 23.8 },
              scenario_forecast: result.target,
            },
            aged: {
              status: "unreachable",
              improved_at_limit: true,
              grams: [35, 15],
              forecast: { status: "available", ibu_42: 24.7 },
              scenario_forecast: { status: "available", ibu_42: 24.7 },
            },
          };
          if (request.type === "brewery/batches/range_hop_calculation") {
            await new Promise<void>((resolve) => (releaseRange = resolve));
            if (rangeError) throw { code: rangeError };
            return {
              ...result,
              confirmation_id: `range:${request.additions?.[0]?.grams}`,
              ...(mixed &&
                request.comparison_id && {
                  comparison_id: "mixed",
                  ...comparison,
                  direction: "increase",
                  ...(agedOutcome === "unconfirmed" && {
                    direction: undefined,
                    aged: {
                      ...comparison.label,
                      status: "unconfirmed",
                      factor: null,
                      scenario_forecast: { status: "available", ibu_42: 23.8 },
                    },
                  }),
                }),
              scenario_ranges: {
                ...(mixed &&
                  request.comparison_id && {
                    label: {
                      bounds: { lower_ibu: 25.9, upper_ibu: 26.7, coverage: "9/9" },
                      coverage: "9/9",
                    },
                    aged: {
                      bounds:
                        agedOutcome === "unconfirmed"
                          ? { lower_ibu: 23.5, upper_ibu: 24.2, coverage: "3/27" }
                          : { lower_ibu: 24.1, upper_ibu: 25.1, coverage: "3/27" },
                      coverage: "3/27",
                      reason: "budget",
                    },
                  }),
                current: unavailableRange
                  ? expectedRange
                  : { bounds, coverage: bounds.coverage, reason: "budget" },
                original: { coverage: "0/27", reason: "budget" },
              },
            };
          }
          await new Promise<void>((resolve) => (releaseSearch = resolve));
          if (mixed) {
            if (!request.additions?.some(({ in_correction_group }) => in_correction_group))
              return {
                ...result,
                recommendation: { status: "unavailable", reason: "no_correction_group" },
              };
            if (agedOutcome === "unchanged-cap") {
              return {
                ...result,
                recommendation: {
                  status: "unchanged",
                  at_limit: true,
                  basis: "aged",
                  grams: [20, 15],
                  actual_forecast: result.current,
                  residual_ibu: -4,
                },
              };
            }
            if (agedOutcome === "reserve-increase" || agedOutcome === "reserve-neutral") {
              return {
                ...result,
                label: { ...comparison.label, status: "unreachable" },
                aged: { ...comparison.aged, status: "confirmed", improved_at_limit: false },
                direction: agedOutcome === "reserve-increase" ? "increase" : "neutral",
                recommendation: { status: "unavailable", reason: "unreachable" },
              };
            }
            if (agedOutcome === "label-only") {
              return {
                ...result,
                label: { ...comparison.label, grams: [20, 15] },
              };
            }
            if (agedOutcome === "unconfirmed") {
              return {
                ...result,
                ...comparison,
                comparison_id: "mixed",
                recommendation: {
                  status: "conditional",
                  basis: "label",
                  grams: comparison.label.grams,
                  reason: "unconfirmed",
                  label_forecast: comparison.label.scenario_forecast,
                },
                aged: {
                  ...comparison.label,
                  status: "unconfirmed",
                  factor: null,
                  scenario_forecast: comparison.label.forecast,
                },
              };
            }
            if (agedOutcome === "decrease") {
              return {
                ...result,
                ...comparison,
                comparison_id: "mixed",
                direction: "decrease",
                recommendation: {
                  status: "confirmed",
                  basis: "aged",
                  grams: [28, 15],
                  actual_forecast: result.target,
                },
                aged: {
                  ...comparison.aged,
                  grams: [28, 15],
                  status: "confirmed",
                  improved_at_limit: false,
                  forecast: { status: "available", ibu_42: 26.4 },
                  scenario_forecast: { status: "available", ibu_42: 26.4 },
                },
              };
            }
            return {
              ...result,
              ...comparison,
              direction: "increase",
              comparison_id: "mixed",
              recommendation: {
                status: "at_limit",
                basis: "aged",
                grams: comparison.aged.grams,
                actual_forecast: comparison.aged.forecast,
                residual_ibu: -1.7,
              },
            };
          }
          const label = {
            status: cap ? "unreachable" : "confirmed",
            improved_at_limit: improves,
            grams: stateChurn ? [30, 15] : [neutral ? appliedGrams : cap && !improves ? 20 : 30],
            forecast: result.current,
            scenario_forecast: result.target,
          };
          return {
            ...result,
            label,
            recommendation: neutral
              ? {
                  status: "confirmed",
                  basis: "label",
                  grams: label.grams,
                  actual_forecast: label.forecast,
                }
              : { status: "unavailable", reason: "budget" },
            limit_grams: stateChurn ? 60.1234567 : 48,
            ...(neutral && { direction: "neutral" }),
            aged: neutral
              ? { ...label, grams: [scenario.includes("lower") ? 0.003 : 20.1] }
              : { ...label, status: "budget", improved_at_limit: false },
          };
        }
        case "brewery/batches/save_hop_plan": {
          if (manualRace) {
            await finishWrite.promise;
            saved = { additions: request.additions!, packages: {} };
            return { batch: { ...batch, hop_plan: saved }, revision: ++revision };
          }
          if (collisions) {
            saved = { additions: request.additions!, packages: saved!.packages };
            return { batch: { ...batch, hop_plan: saved }, revision: ++revision };
          }
          expect(request).toMatchObject({
            additions: [
              { grams: neutral ? appliedGrams : manualFallback ? 31.543219 : 31.5 },
              ...(withPreview || previewFirstPin ? [{ grams: 15 }] : []),
            ],
          });
          if (previewFirstPin) {
            expect(request).toEqual({
              type: "brewery/batches/save_hop_plan",
              ...newPinRequest,
              confirmation_id: partialConfirmation(),
            });
            if (!changedPartialDay) {
              changedPartialDay = true;
              const snapshot = firstPinPlan.packages[id]!;
              firstPinPlan = {
                ...firstPinPlan,
                packages: {
                  [id]: {
                    ...snapshot,
                    evaluated_on: "2026-07-12",
                    aging: { ...snapshot.aging, factor: 0.81 },
                  },
                },
              };
              throw { code: "hop_confirmation_stale" };
            }
            saved = structuredClone(firstPinPlan);
            revision++;
            if (partialAckMismatch) {
              const snapshot = firstPinPlan.packages[id]!;
              saved.packages = {
                [id]: { ...snapshot, aging: { ...snapshot.aging, factor: 0.7 } },
              };
              return { batch: { ...batch, hop_plan: saved }, revision };
            }
            throw { code: "disconnected" };
          }
          if (firstPin) {
            if (withPreview) expect(request.confirmation_id).toBe("planned-day-preview");
            expect(request).toMatchObject({
              package_revisions: withPreview ? {} : { [id]: 1 },
              additions: [
                { package_id: id, variety: original.name, grams: 31.5 },
                ...(withPreview ? [ekgDose] : []),
              ],
            });
            saved = {
              ...(withPreview && { basis: firstPinPlan.basis, forecast }),
              additions: request.additions!,
              packages: {
                ...(withPreview && { [ekgId]: refreshedEkg }),
                [id]: withPreview
                  ? refreshedCascade
                  : {
                      ...evaluated,
                      evaluated_on: laterDay ? "2026-07-21" : "2026-07-13",
                      aging: { factor: 0.8 },
                    },
              },
            };
            revision++;
            throw { code: "disconnected" };
          }
          if (liveSelection && revision === 1) {
            expect(request).toMatchObject({ package_revisions: changedPin ? {} : { [id]: 1 } });
            saved = {
              additions: [{ ...dose, package_id: id, grams: 42 }],
              packages: {
                [id]: {
                  ...pinned,
                  passport: {
                    ...passport,
                    facts: {
                      ...passport.facts,
                      declared_aa_pct: 12,
                      ...(changedPin && {
                        harvest_year: { value: 2025, source: "reported" },
                        growing_origin: { country_code: "GB" },
                        purchased: { precision: "day", value: "2026-12-03", source: "reported" },
                        retail_repacked: { precision: "month", value: "2026-11" },
                      }),
                    },
                  },
                  evaluated_on: "2026-12-03",
                  aging: { factor: 0.9803940892907503 },
                },
              },
            };
            revision = 2;
            throw { code: "planning_conflict" };
          }
          if (liveSelection) {
            expect(request).toMatchObject({
              expected_revision: 2,
              package_revisions: {},
              additions: [{ package_id: id }],
            });
          } else {
            expect(request).toMatchObject({ package_revisions: {} });
          }
          const confirmed = {
            additions: request.additions!,
            packages: saved?.packages ?? {},
            ...(manualFallback && { basis }),
            ...(scenario.includes("pinned aging after lost ACK") && { basis: firstPinPlan.basis }),
            ...(exact && {
              basis,
              forecast: hasRange ? { ...forecast, range: expectedRange } : forecast,
              target_ibu: 26.4,
            }),
          };
          if (exact)
            expect(request.confirmation_id).toBe(
              hasRange ? "range:31.5" : neutral ? String(appliedGrams) : "31.5",
            );
          if (delayedRead) {
            expect(request).toMatchObject({
              batch_id: batch.id,
              expected_revision: 1,
              expected_recipe_revision: 1,
              additions: [{ package_id: id, grams: 31.5 }],
            });
          }

          if (manualFallback) expect(request.confirmation_id).toBeUndefined();
          if (lostAck) {
            saved =
              scenario === "different pinned aging after lost ACK"
                ? {
                    ...confirmed,
                    packages: {
                      [id]: { ...pinned, evaluated_on: "2026-12-10", aging: { factor: 0.8 } },
                    },
                  }
                : scenario === "different unavailable range reason after lost ACK"
                  ? {
                      ...confirmed,
                      forecast: {
                        ...forecast,
                        range: { ...expectedRange, reason: "missing_input" },
                      },
                    }
                  : scenario === "absent rather than accepted unavailable range after lost ACK"
                    ? { ...confirmed, forecast }
                    : confirmed;
            revision = unknownCoverage ? 3 : 2;
            throw { code: "disconnected" };
          }
          revision = 3;
          saved =
            scenario === "other plan"
              ? { ...confirmed, additions: [{ ...dose, grams: 42 }] }
              : confirmed;
          failRead = scenario === "lost read";
          return { batch: { ...batch, hop_plan: confirmed }, revision: 2 };
        }
        case "brewery/batches/get": {
          const stale = staleUserRead || staleAck;
          staleAck = false;
          const delayedUser = holdUserRead;
          if (delayedUser) {
            holdUserRead = false;
            await new Promise<void>((resolve) => (switchUserRead = resolve));
          }
          if (delayedRead && revision === 2 && !releaseRead)
            await new Promise<void>((resolve) => (releaseRead = resolve));
          if (failRead) {
            failRead = false;
            throw new Error("Confirmation read lost");
          }
          return {
            batch: {
              ...batch,
              brew:
                dateMoved || (firstPin && revision > 1 && laterDay)
                  ? { ...brew, planned_at: "2026-07-20T21:30:00Z" }
                  : brew,
              hop_plan: stale ? undefined : previewFirstPin ? structuredClone(saved) : saved,
            },
            ...(!stale &&
              unavailableRange &&
              saved?.forecast && {
                effective_hop_ibu: saved.forecast.baseline_ibu,
                effective_hop_range: saved.forecast.range,
              }),
            revision: stale ? 1 : revision,
            recipe_revision: recipeRevision,
            edit_form: {
              schema: [],
              data: {
                planned_at:
                  dateMoved || (firstPin && revision > 1 && laterDay)
                    ? localMovedAt
                    : localPlannedAt,
              },
            },
            hop_editor_rows: [
              {
                original: incompatible ? { ...original, name: "Chinook" } : original,
                dose: incompatible
                  ? { ...dose, variety: "Chinook" }
                  : (saved?.additions[0] ?? dose),
                correctable: true,
              },
              ...(stateChurn || mixed || unsupported || collisions || withPreview || previewFirstPin
                ? [
                    {
                      original: ekg,
                      dose: saved?.additions[1] ?? ekgDose,
                      correctable: !unsupported && !withPreview,
                    },
                  ]
                : []),
            ],
            effective_recipe: {
              ...stout.recipe,
              beerjson: {
                ...stout.recipe.beerjson,
                ...(previewFirstPin && { batch_size: firstPinBatchSize }),
                ...((unsupported || neutralEqual) && {
                  type: "all grain",
                  batch_size: { unit: "l", value: 25 },
                  original_gravity: { unit: "sg", value: 1.055 },
                  boil: {
                    boil_time: { unit: "min", value: 60 },
                    pre_boil_size: { unit: "l", value: 29 },
                  },
                }),
                ingredients: {
                  ...stout.recipe.beerjson.ingredients,
                  ...((unsupported || neutralEqual) && {
                    fermentable_additions:
                      stout.recipe.beerjson.ingredients.fermentable_additions.map((grain) => ({
                        ...grain,
                        type: "grain",
                      })),
                  }),
                  hop_additions:
                    stateChurn ||
                    mixed ||
                    unsupported ||
                    collisions ||
                    withPreview ||
                    previewFirstPin
                      ? [original, ekg]
                      : [original],
                },
              },
            },
          };
        }
        default:
          throw new Error(request.type);
      }
    },
  );
  socket.read = callWS;
  const context = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: false, ...((stateChurn || unknownCoverage) && { id: "brewer-a" }) },
    config: { time_zone: "Asia/Yekaterinburg" },
    connection: socket,
  };
  const card =
    stateChurn || unknownCoverage
      ? createBreweryCard()
      : mountCatalog(callWS as HomeAssistant["callWS"]);
  if (stateChurn || unknownCoverage) {
    card.setConfig({ navigation_history: false });
    card.layout = undefined;
    card.preview = false;
    card.hass = context;
    document.body.append(card);
  } else if (
    firstPin ||
    delayedRead ||
    mixed ||
    readConflict ||
    collisions ||
    sameNamePackages ||
    liveSelection
  ) {
    card.hass = context;
  }
  const root = card.shadowRoot!;
  const batchRow = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const hops = () => root.querySelector<HTMLElement>('section[aria-label="Hopping"]');
  const button = (text: string) =>
    [...(hops()?.querySelectorAll<HTMLElement>("ha-button") ?? [])].find(
      (element) =>
        element.textContent?.trim() === text && !element.closest('[style*="display: none"]'),
    );
  const recovery = () =>
    [...root.querySelectorAll<HTMLElement>("ha-button")].find(
      (element) => element.textContent?.trim() === "Finish the technology settings",
    );
  const editHopPlan = () =>
    hops()?.querySelector<HTMLElement>('ha-icon-button[label="Edit hop plan"]') ?? undefined;
  const grams = () => hops()?.querySelector<HTMLInputElement>(".dose .decimal input");
  async function openTechnology(editable = true) {
    await waitForUi(() => expect(batchRow()).toBeTruthy());
    batchRow()!.click();
    await waitForUi(() => expect(hops()).toBeTruthy());
    root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
    if (editable) await waitForUi(() => expect(editHopPlan()).toBeTruthy());
    else {
      await nextTick();
      expect(editHopPlan()).toBeUndefined();
    }
  }
  await openTechnology();
  editHopPlan()!.click();
  await waitForUi(() => expect(grams()).toBeTruthy());
  if (manualRace) {
    await waitForUi(() => {
      expect(
        callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/preview_hop_calculation"),
      ).toHaveLength(1);
      expect(hops()?.querySelector(".calculation")?.getAttribute("aria-busy")).toBe("true");
    });
    const writes = () =>
      callWS.mock.calls.flatMap(([command]) =>
        command.type === "brewery/batches/save_hop_plan" ? [command] : [],
      );
    expect(button("Save")).toHaveProperty("disabled", false);
    button("Save")!.click();
    await waitForUi(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      type: "brewery/batches/save_hop_plan",
      batch_id: batch.id,
      expected_revision: 1,
      expected_recipe_revision: 1,
      package_revisions: {},
      additions: [dose],
    });
    oldPreview.resolve();
    await waitForUi(() => expect(oldPreviewSettled).toBe(true));
    await nextTick();
    expect(hops()?.textContent).not.toContain("Check batch state");
    finishWrite.resolve();
    await waitForUi(() => {
      expect(grams()).toBeFalsy();
      expect(editHopPlan()).toHaveProperty("disabled", false);
      expect(root.activeElement).toBe(editHopPlan());
    });
    expect(hops()?.textContent).not.toContain("Check batch state");
    expect(hops()?.textContent).not.toContain("Check save");
    expect(writes()).toHaveLength(1);
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(2);
    editHopPlan()!.click();
    await waitForUi(() => expect(grams()?.value).toBe("20"));
    return;
  }
  if (sameNamePackages) {
    const row = () => hops()!.querySelector(".dose")!;
    expect(hops()!.querySelectorAll(".dose")).toHaveLength(1);
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/hop_packages/list")).toHaveLength(
      0,
    );
    grams()!.value = "0,000";
    grams()!.dispatchEvent(new Event("input", { bubbles: true }));
    const openPicker = () => row().querySelector<HTMLElement>(".assignment ha-button")!.click();
    const choices = () => [...hops()!.querySelectorAll<HTMLElement>(".passport-choice")];
    const numbers = () => choices().map((choice) => choice.textContent?.match(/№\d+/)?.[0]);
    for (const [index, pack] of mixedNamePassports.entries()) {
      openPicker();
      await waitForUi(() => expect(numbers()).toEqual(["№1", "№2", "№3"]));
      if (index > 0) expect(choices()[index - 1]?.getAttribute("aria-current")).toBe("true");
      const number = numbers()[index];
      choices()[index]!.click();
      await waitForUi(() => {
        expect(row().querySelector(".package")?.textContent?.match(/№\d+/)?.[0]).toBe(number);
        expect(row().querySelector(".package")?.textContent).toContain("Label AA 9 %");
        expect(hops()!.querySelector(".addition-basis ul")?.textContent).toContain("12/10/2026");
      });
      const label = row().querySelector(".package")!.textContent;
      expect(label).not.toContain(pack.id);
      expect(label).not.toMatch(/2027|2025|12\/10\/2026/);
      expect(grams()?.value).toBe("0,000");
    }
    openPicker();
    await waitForUi(() => {
      expect(numbers()).toEqual(["№1", "№2", "№3"]);
      expect(choices()[2]?.getAttribute("aria-current")).toBe("true");
      expect(button("No package")).toBeTruthy();
    });
    button("No package")!.click();
    await waitForUi(() => expect(row().querySelector(".package")).toBeNull());
    expect(row().querySelector(".variety-field ha-input")).toHaveProperty("value", original.name);
    expect(grams()?.value).toBe("0,000");
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/hop_packages/list")).toHaveLength(
      4,
    );
    expect(
      callWS.mock.calls.filter(([r]) => /search_hop|range_hop|save_hop/.test(r.type)),
    ).toHaveLength(0);
    return;
  }
  if (collisions) {
    const rows = () => [...hops()!.querySelectorAll(".dose")];
    const choose = async (index: number, number?: number) => {
      rows()[index].querySelector<HTMLElement>(".assignment ha-button")!.click();
      const action = await waitForUi(() => {
        const choices = [...hops()!.querySelectorAll<HTMLElement>(".passport-choice")];
        expect(choices.map((entry) => entry.textContent?.match(/№\d/)?.[0])).toEqual([
          "№1",
          "№2",
          "№3",
        ]);
        if (number) {
          const choice = choices[number - 1]!;
          expect(choice.getAttribute("aria-disabled")).toBe("false");
          return choice;
        }
        const remove = button("No package");
        expect(remove).toHaveProperty("disabled", false);
        return remove!;
      });
      action.click();
      await nextTick();
    };
    const forms = () => rows().map((row) => row.querySelector(".package")?.textContent);
    const listReads = () =>
      callWS.mock.calls.filter(([r]) => r.type === "brewery/hop_packages/list");
    expect(forms()[0]).toContain("Package 1 in this plan");
    expect(forms()[1]).toContain("Package 2 in this plan");
    expect(hops()?.textContent).not.toContain("№");
    expect(hops()?.textContent).not.toContain(identicalPassports[1]!.id);
    expect(listReads()).toHaveLength(0);
    button("Cancel")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    editHopPlan()!.click();
    await waitForUi(() => expect(forms()[1]).toContain("Package 2 in this plan"));
    expect(listReads()).toHaveLength(0);
    await choose(0, 2);
    expect(forms()[0]).toContain("№2");
    expect(forms()[1]).toContain("№3");
    await choose(0);
    expect(forms()[0]).toBeUndefined();
    expect(forms()[1]).toContain("№3");
    expect(
      rows()[0].querySelector<HTMLElement & { value: string }>(".variety-field ha-input")?.value,
    ).toBe(original.name);
    await choose(0, 3);
    expect(forms().every((text) => text?.includes("№3"))).toBe(true);
    conflictOnPreview = true;
    grams()!.value = "20,125";
    grams()!.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForUi(() => expect(button("Check batch state")).toBeTruthy());
    button("Check batch state")!.click();
    await waitForUi(() => expect(button("Keep draft with current batch")).toBeTruthy());
    button("Keep draft with current batch")!.click();
    await waitForUi(() => expect(button("Confirm pinned passport")).toBeTruthy());
    expect(root.querySelectorAll(".pin-conflict")).toHaveLength(1);
    expect(button("Save")).toHaveProperty("disabled", true);
    button("Confirm pinned passport")!.click();
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
    expect(forms().every((text) => text?.includes("Label AA 12 %"))).toBe(true);
    button("Save")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    expect(
      callWS.mock.calls.flatMap(([command]) =>
        command.type === "brewery/batches/save_hop_plan" ? [command] : [],
      ),
    ).toEqual([
      {
        type: "brewery/batches/save_hop_plan",
        batch_id: batch.id,
        expected_revision: 2,
        expected_recipe_revision: 1,
        package_revisions: {},
        additions: [
          { ...dose, package_id: identicalPassports[2]!.id, grams: 20.125 },
          { ...ekgDose, package_id: identicalPassports[2]!.id, variety: original.name },
        ],
      },
    ]);
    return;
  }
  if (readConflict) {
    const reads = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get");
    const writes = () =>
      callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/save_hop_plan");
    const check = () =>
      [...root.querySelectorAll<HTMLElement>("ha-button")].find(
        (node) =>
          node.textContent?.trim() === "Check batch state" &&
          !node.closest('[style*="display: none"]'),
      );
    const retries = () =>
      [...root.querySelectorAll<HTMLElement>("ha-button")].filter(
        (node) => node.textContent?.trim() === "Retry" && !node.closest('[style*="display: none"]'),
      );
    const keep = () => button("Keep draft with current batch");
    const grain = () => root.querySelector('section[aria-label="Grain preparation"]');
    await waitForUi(() => {
      expect(check()).toBeTruthy();
      expect(grain()?.querySelector('[role="alert"]')).toBeTruthy();
    });
    expect(retries()).toEqual([]);
    expect(hops()?.textContent).toContain("Batch data changed");
    expect(button("Check save")).toBeUndefined();
    expect(keep()).toBeUndefined();
    expect(button("Save")).toHaveProperty("disabled", true);
    button("Save")!.click();
    expect(writes()).toHaveLength(0);
    failRead = true;
    check()!.click();
    await waitForUi(() => {
      expect(reads()).toHaveLength(2);
      expect(hops()?.textContent).toContain("Could not read the batch");
      expect(check()).toHaveProperty("disabled", false);
    });
    expect(keep()).toBeUndefined();
    const recovery = check()!;
    recovery.tabIndex = 0;
    recovery.focus();
    check()!.click();
    await waitForUi(() => {
      expect(reads()).toHaveLength(3);
      expect(hops()?.textContent).toContain("Keep draft with current batch");
      expect(keep()).toBeTruthy();
    });
    expect(root.activeElement).toBe(keep());
    keep()!.click();
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
    const retryGrain = retries().find((node) => grain()?.contains(node));
    expect(retryGrain).toBeTruthy();
    recipeRevision++;
    retryGrain!.click();
    await waitForUi(() => expect(reads()).toHaveLength(4));
    await waitForUi(() => expect(keep()).toBeTruthy());
    keep()!.click();
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
    conflictOnPreview = true;
    grams()!.value = "32,045";
    grams()!.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForUi(() => expect(check()).toBeTruthy());
    incompatible = true;
    check()!.click();
    await waitForUi(() => expect(hops()?.textContent).toContain("The recipe additions changed"));
    expect(keep()).toBeUndefined();
    expect(grams()?.value).toBe("32,045");
    expect(button("Save")).toHaveProperty("disabled", true);
    button("Cancel")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    editHopPlan()!.click();
    await waitForUi(() => expect(grams()?.value).toBe("20"));
    expect(hops()?.querySelector(".dose .variety-field ha-input")).toHaveProperty(
      "value",
      "Chinook",
    );
    conflictOnPreview = true;
    grams()!.value = "33";
    grams()!.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForUi(() => expect(check()).toBeTruthy());
    button("Cancel")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    expect(editHopPlan()).toHaveProperty("disabled", true);
    expect(button("Check save")).toBeUndefined();
    root.querySelector<HTMLElement>("#batch-tab-overview")!.click();
    await waitForUi(() => expect(check()?.closest(".hop-recovery-slot")).toBeTruthy());
    expect(retries()).toEqual([]);
    check()!.click();
    await waitForUi(() => expect(editHopPlan()).toHaveProperty("disabled", false));
    expect(grams()).toBeFalsy();
    expect(reads()).toHaveLength(6);
    failRead = true;
    socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => {
      expect(reads()).toHaveLength(7);
      expect(retries()).toHaveLength(1);
    });
    expect(check()).toBeUndefined();
    expect(retries()[0].closest(".hop-recovery-slot")).toBeNull();
    retries()[0].click();
    await waitForUi(() => {
      expect(reads()).toHaveLength(8);
      expect(retries()).toEqual([]);
    });
    expect(writes()).toHaveLength(0);
    return;
  }
  const doseCells = () =>
    [...hops()!.querySelectorAll(".dose-comparison tbody tr")].map((row) =>
      [...row.querySelectorAll("td > span:last-child")].map((cell) => cell.textContent?.trim()),
    );
  if (unsupported) {
    await waitForUi(() => expect(hops()?.textContent).toContain("Missing inputs"));
    expect(doseCells()).toEqual([
      ["20 g", "0 g"],
      ["2 mL", "2 mL"],
    ]);
    const entries = hops()!.querySelectorAll(".dose");
    expect(entries[1].querySelector(".decimal")).toBeNull();
    expect(entries[1].querySelector("ha-checkbox")).toBeNull();
    expect(entries[1].textContent).toContain("Dose adjustment leaves this amount unchanged");
    expect(entries[0].querySelector(".original")?.textContent).toContain("60 min");
    expect(entries[1].querySelector(".original")?.textContent).toContain("10 min");
    expect(entries[1].querySelector(".original")?.textContent).toContain("5 min");
    expect(entries[1].querySelector(".original")?.textContent).toMatch(/continuous/i);
    const headers = [...hops()!.querySelectorAll(".editor-group h4")].map(
      (node) => node.textContent,
    );
    expect(headers[0]).toMatch(/Boil.*2/s);
    expect(headers[1]).toMatch(/Mash.*1/s);
    expect(grams()?.value).toBe("0");
    const calls = callWS.mock.calls.length;
    for (const value of ["", "-1"]) {
      grams()!.value = value;
      grams()!.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(doseCells()[0].at(-1)).toBe(value ? "-1 g" : "—");
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(entries[0].textContent).toContain("Enter a nonnegative dose");
    }
    expect(callWS.mock.calls).toHaveLength(calls);
    return;
  }
  if (neutralEqual) {
    await waitForUi(() =>
      expect(hops()?.querySelector(".bitterness")?.textContent).toContain("22.4 IBU"),
    );
    button("Find hop doses")!.click();
    await waitForUi(() => expect(releaseSearch).toBeDefined());
    releaseSearch!();
    await waitForUi(() => expect(button("Find hop doses")).toHaveProperty("disabled", false));
    const checkEqualResult = () => {
      expect(hops()?.textContent).toContain("The proposed doses already match the draft.");
      expect(hops()?.textContent).not.toContain("Alternatives unavailable");
      expect(hops()?.querySelector(".forecasts")).toBeNull();
      expect(doseCells()).toEqual([]);
      expect(button("Apply label doses")).toBeUndefined();
    };
    checkEqualResult();
    for (const distinct of [false, true]) {
      distinctLabelRange = distinct;
      releaseRange = undefined;
      button("Calculate IBU range")!.click();
      await waitForUi(() => expect(releaseRange).toBeDefined());
      releaseRange!();
      await waitForUi(() =>
        expect(button("Calculate IBU range")).toHaveProperty("disabled", false),
      );
      expect(hops()?.querySelector(".current-range")?.textContent).toContain("21.3 – 23.9 IBU");
      if (distinct) {
        expect(doseCells()).toEqual([["20 g", "20 g", "20 g"]]);
        const label = hops()?.querySelector(".forecasts section");
        expect(label?.textContent).toContain("Conditional range: 21.3 – 23.9 IBU");
        expect(hops()?.querySelectorAll(".forecasts section")).toHaveLength(1);
      } else {
        checkEqualResult();
      }
    }
    expect(
      callWS.mock.calls.flatMap(([{ type, comparison_id }]) =>
        type.endsWith("_hop_calculation") ? [[type.split("/").at(-1), comparison_id]] : [],
      ),
    ).toEqual([
      ["preview_hop_calculation", undefined],
      ["search_hop_calculation", undefined],
      ["range_hop_calculation", "neutral"],
      ["range_hop_calculation", "neutral"],
    ]);
    return;
  }
  if (mixed) {
    const bitternessPairs = () =>
      [...hops()!.querySelectorAll(".bitterness > div")].map((pair) =>
        [...pair.children].map((part) => part.textContent?.trim()),
      );
    {
      await waitForUi(() =>
        expect(hops()?.querySelector(".bitterness")?.textContent).toContain("26.4 IBU"),
      );
      expect(hops()?.querySelector(".calculation")?.textContent).toMatch(
        /Author's estimate\s*·\s*0 IBU/,
      );
      expect(hops()?.querySelector(".dose-comparison")).toBeNull();
      button("Find hop doses")!.click();
      await waitForUi(() => expect(button("Find hop doses")).toHaveProperty("disabled", true));
      vi.useFakeTimers();
      try {
        releaseSearch!();
        await vi.advanceTimersByTimeAsync(0);
        const beforePause = callWS.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(button("Apply doses")).toBeTruthy();
        expect(callWS.mock.calls).toHaveLength(beforePause);
        button("Calculate IBU range")!.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(button("Calculate IBU range")).toHaveProperty("disabled", true);
        expect(callWS.mock.calls.at(-1)?.[0]).toMatchObject({ comparison_id: "mixed" });
        releaseRange!();
        await vi.advanceTimersByTimeAsync(0);
        expect(hops()?.textContent).toContain("24.1 – 25.1 IBU");
        const afterRange = callWS.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(callWS.mock.calls).toHaveLength(afterRange);
      } finally {
        vi.useRealTimers();
      }
      expect(hops()?.querySelector(".dose-comparison tbody")?.textContent).toMatch(
        /Cascade.*60 min.*Cascade.*10 min/s,
      );
      const [recipe, label, aged] = hops()!.querySelectorAll(".forecasts section");
      expect(recipe.textContent).toContain("21.3 IBU");
      expect(label.textContent).toContain("26.4 IBU");
      expect(label.textContent).toContain("23.8 IBU");
      expect(label.textContent).not.toContain("9/9");
      expect(label.textContent).not.toContain("unreachable");
      expect(aged.textContent).toContain("24.7 IBU");
      expect(aged.textContent).toContain("3/27");
      expect(aged.textContent).toContain("Target is unreachable");
      expect(aged.textContent).toContain("Calculation budget exhausted");
      expect(aged.textContent).toContain("Aging calls for a higher dose");
      expect(recipe.textContent).not.toContain("0/27");
      expect(hops()?.querySelector(".calculation ha-expansion-panel")?.textContent).toContain(
        "0/27",
      );
      expect(bitternessPairs()).toEqual([
        ["Calculated target", "26.4 IBU"],
        ["Current forecast", "22.4 IBU"],
      ]);
      expect(hops()?.querySelector(".current-range")?.textContent?.trim()).toBe(
        "Raw material scenarios: 22.8 IBU · 1/27 · Partial coverage · Calculation budget exhausted",
      );
      expect(doseCells()).toEqual([
        ["20 g", "30.4 g", "35 g", "20 g"],
        ["15 g", "15 g", "15 g", "15 g"],
      ]);
      {
        const before = callWS.mock.calls.length;
        const table = hops()?.querySelector(".dose-comparison");
        vi.useFakeTimers();
        try {
          card.hass = { ...context, locale: { number_format: "decimal_comma" } };
          await vi.advanceTimersByTimeAsync(250);
        } finally {
          vi.useRealTimers();
        }
        expect(hops()?.querySelector(".dose-comparison")).toBe(table);
        expect(bitternessPairs()).toEqual([
          ["Calculated target", "26,4 IBU"],
          ["Current forecast", "22,4 IBU"],
        ]);
        expect(hops()?.querySelector(".current-range")?.textContent).toContain("22,8 IBU · 1/27");
        expect(label.textContent).toContain("25,9 – 26,7 IBU");
        expect(aged.textContent).toContain("24,1 – 25,1 IBU");
        expect(label.textContent).toContain("By label");
        expect(doseCells()).toEqual([
          ["20 g", "30,4 g", "35 g", "20 g"],
          ["15 g", "15 g", "15 g", "15 g"],
        ]);
        expect(callWS.mock.calls).toHaveLength(before);
        card.hass = context;
        await nextTick();
      }

      expect(button("Apply doses")).toBeTruthy();
      button("Apply doses")!.click();
      await nextTick();
      expect(
        [...hops()!.querySelectorAll<HTMLInputElement>(".dose .decimal input")].map(
          (input) => input.value,
        ),
      ).toEqual(["35", "15"]);
      {
        vi.useFakeTimers();
        try {
          const inputs = hops()!.querySelectorAll<HTMLInputElement>(".dose .decimal input");
          for (const input of inputs) {
            input.value = "0";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await vi.advanceTimersByTimeAsync(200);
          expect(hops()?.querySelector(".bitterness strong:nth-of-type(1)")?.textContent).toBe(
            "26.4 IBU",
          );
          expect(hops()?.querySelector(".bitterness > div:nth-child(2) strong")?.textContent).toBe(
            "0 IBU",
          );
          expect(doseCells().map((row) => row.at(-1))).toEqual(["0 g", "0 g"]);
        } finally {
          vi.useRealTimers();
        }
      }
      button("Cancel")!.click();
      await nextTick();
      expect(
        callWS.mock.calls.filter(([request]) => request.type.endsWith("/save_hop_plan")),
      ).toHaveLength(0);
    }
    editHopPlan()!.click();
    await waitForUi(() => expect(hops()?.querySelector(".bitterness")).toBeTruthy());
    releaseSearch = undefined;
    button("Find hop doses")!.click();
    await waitForUi(() => expect(releaseSearch).toBeDefined());
    const changedDose = hops()!.querySelector<HTMLInputElement>(".dose .decimal input")!;
    changedDose.value = "21";
    changedDose.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    releaseSearch!();
    await waitForUi(() =>
      expect(callWS.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "brewery/batches/preview_hop_calculation",
        additions: [expect.objectContaining({ grams: 21 }), expect.objectContaining({ grams: 15 })],
      }),
    );
    expect(button("Apply doses")).toBeUndefined();
    expect(callWS.mock.calls.some(([request]) => request.type.endsWith("/save_hop_plan"))).toBe(
      false,
    );
    changedDose.value = "20";
    changedDose.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForUi(() =>
      expect(hops()?.querySelector(".bitterness")?.textContent).toContain("22.4 IBU"),
    );
    const adjust = hops()!.querySelector<HTMLElement & { checked: boolean }>(
      ".editor .dose ha-checkbox",
    )!;
    adjust.checked = false;
    adjust.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    async function runSearch() {
      releaseSearch = undefined;
      button("Find hop doses")!.click();
      await waitForUi(() => expect(releaseSearch).toBeDefined());
      releaseSearch!();
      await waitForUi(() => expect(button("Find hop doses")).toHaveProperty("disabled", false));
    }
    await runSearch();
    expect(hops()?.textContent).toContain("Select a positive recipe dose to adjust");
    expect(button("Apply label doses")).toBeUndefined();
    adjust.checked = true;
    adjust.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    for (const outcome of ["reserve-increase", "reserve-neutral", "unchanged-cap"] as const) {
      agedOutcome = outcome;
      await runSearch();
      const recommendation = hops()?.querySelector(".recommendation");
      expect(recommendation?.textContent).toContain(
        outcome === "unchanged-cap" ? "Improvement at the +1 g/L limit" : "Target is unreachable",
      );
      if (outcome === "unchanged-cap") expect(recommendation?.textContent).toContain("4 IBU");
      expect(button("Apply doses")).toBeUndefined();
    }
    agedOutcome = "label-only";
    await runSearch();
    expect(doseCells()).toEqual([
      ["20 g", "20 g", "20 g"],
      ["15 g", "15 g", "15 g"],
    ]);
    expect(hops()?.querySelector(".forecasts")?.textContent).toContain("23.8 IBU");
    expect(hops()?.querySelector(".bitterness")?.textContent).toContain("22.4 IBU");
    expect(button("Apply aged doses")).toBeUndefined();
    agedOutcome = "unconfirmed";
    await runSearch();
    button("Calculate IBU range")!.click();
    await waitForUi(() => expect(releaseRange).toBeDefined());
    releaseRange!();
    await waitForUi(() => expect(hops()?.textContent).toContain("23.5 – 24.2 IBU"));
    const fallback = hops()!.querySelectorAll(".forecasts section")[2];
    expect(fallback.textContent).toContain("Search: Search was inconclusive");
    expect(fallback.textContent).toContain("23.8 IBU");
    expect(fallback.textContent).toContain("With aging");
    expect(fallback.textContent).toContain("Reserve");
    expect(doseCells()[0][2]).toMatch(/30\.4 g\s*Reserve/);
    expect(doseCells()[0].at(-1)).toBe("20 g");
    expect(button("Apply aged doses")).toBeUndefined();
    expect(button("Apply doses")).toBeDefined();

    agedOutcome = "decrease";
    releaseSearch = undefined;
    button("Find hop doses")!.click();
    await waitForUi(() => expect(releaseSearch).toBeDefined());
    vi.useFakeTimers();
    try {
      releaseSearch!();
      await vi.advanceTimersByTimeAsync(0);
      expect(hops()?.textContent).toContain("Aging calls for a lower dose");
      const applyAged = button("Apply doses")!;
      applyAged.tabIndex = 0;
      applyAged.focus();
      expect(root.activeElement).toBe(applyAged);
      const beforeRetry = callWS.mock.calls.length;
      const resultText = hops()?.textContent;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(root.activeElement).toBe(applyAged);
      expect(button("Apply doses")).toBe(applyAged);
      expect(hops()?.textContent).toBe(resultText);
      expect(callWS.mock.calls).toHaveLength(beforeRetry);
      async function requestRange(comparisonId: string | undefined) {
        releaseRange = undefined;
        button("Calculate IBU range")!.click();
        await vi.advanceTimersByTimeAsync(0);
        const request = callWS.mock.calls.at(-1)?.[0];
        expect(request?.type).toBe("brewery/batches/range_hop_calculation");
        if (comparisonId) expect(request).toMatchObject({ comparison_id: comparisonId });
        else expect(request).not.toHaveProperty("comparison_id");
        releaseRange!();
        await vi.advanceTimersByTimeAsync(0);
      }
      await requestRange("mixed");
      const priorForecast = hops()?.querySelector(".bitterness");
      const priorRange = hops()?.querySelector(".current-range");
      const rangeText = priorRange?.textContent;
      const forecastText = priorForecast?.textContent;
      expect(rangeText).toContain("1/27");
      const beforeTimeout = callWS.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(callWS.mock.calls).toHaveLength(beforeTimeout);
      rangeError = "hop_calculation_timeout";
      await requestRange("mixed");
      expect(hops()?.textContent).toContain("Calculation timed out. Run it again.");
      expect(hops()?.querySelector(".bitterness")).toBe(priorForecast);
      expect(priorForecast?.textContent).toBe(forecastText);
      expect(hops()?.querySelector(".current-range")).toBe(priorRange);
      expect(priorRange?.textContent).toBe(rangeText);
      expect(root.activeElement).toBe(applyAged);
      expect(callWS.mock.calls).toHaveLength(beforeTimeout + 1);
      rangeError = undefined;
      await requestRange("mixed");
      rangeError = "hop_confirmation_stale";
      await requestRange("mixed");
      expect(hops()?.textContent).toContain("The estimate is no longer current");
      expect(hops()?.querySelector(".bitterness")).toBeNull();
      expect(button("Apply aged doses")).toBeUndefined();

      card.hass = { ...context, language: "ru" };
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelector(".calculation")?.textContent).toContain(
        "Оценка больше не актуальна",
      );
      card.hass = context;
      await vi.advanceTimersByTimeAsync(0);

      const beforeRecovery = callWS.mock.calls.length;
      rangeError = "hop_calculation_timeout";
      await requestRange(undefined);
      expect(hops()?.textContent).toContain("The estimate is no longer current");
      expect(hops()?.textContent).toContain("Calculation timed out. Run it again.");
      rangeError = undefined;
      await requestRange(undefined);
      expect(hops()?.textContent).not.toContain("The estimate is no longer current");
      expect(hops()?.textContent).not.toContain("Calculation timed out");
      expect(hops()?.textContent).not.toContain("Alternatives unavailable");
      expect(hops()?.querySelector(".current-range")?.textContent).toContain("1/27");
      expect(button("Apply label doses")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);

      releaseSearch = undefined;
      button("Find hop doses")!.click();
      await vi.advanceTimersByTimeAsync(0);
      releaseSearch!();
      await vi.advanceTimersByTimeAsync(0);
      expect(button("Apply doses")).toBeDefined();
      expect(callWS.mock.calls.slice(beforeRecovery).map(([{ type }]) => type)).toEqual([
        "brewery/batches/range_hop_calculation",
        "brewery/batches/range_hop_calculation",
        "brewery/batches/search_hop_calculation",
      ]);

      rangeError = "hop_confirmation_stale";
      await requestRange("mixed");
      button("Save")!.click();
      await vi.advanceTimersByTimeAsync(0);
      const writes = callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/save_hop_plan");
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).not.toHaveProperty("confirmation_id");
    } finally {
      vi.useRealTimers();
    }
    return;
  }
  if (stateChurn) {
    for (const [index, name] of [original.name, ekg.name].entries()) {
      hops()!.querySelectorAll<HTMLElement>(".dose .assignment ha-button")[index]!.click();
      const choice = () =>
        [...root.querySelectorAll<HTMLElement>(".passport-choice")].find((node) =>
          node.textContent?.includes(name),
        );
      await waitForUi(() => expect(choice()).toBeTruthy());
      choice()!.click();
      await nextTick();
    }
    await waitForUi(() => expect(releasePreview).toBeDefined());
    const previews = () =>
      callWS.mock.calls.flatMap(([request]) =>
        request.type.endsWith("/preview_hop_calculation") ? [request.additions?.[0]?.grams] : [],
      );
    let state = 0;
    async function updateHass(count: number) {
      for (let index = 0; index < count; index++) {
        card.hass = {
          ...context,
          states: { "sensor.unrelated": { state: String(++state) } },
        } as HomeAssistant;
        await nextTick();
        await vi.advanceTimersByTimeAsync(index % 10 === 9 ? 210 : 1);
      }
    }
    const changeDose = async (value: string) => {
      grams()!.value = value;
      grams()!.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    };

    vi.useFakeTimers();
    try {
      await updateHass(20);
      expect(previews()).toEqual([20]);
      expect(hops()!.querySelector(".forecasts")).toBeNull();
      releasePreview!();
      await vi.advanceTimersByTimeAsync(200);
      expect(hops()?.textContent).toContain("22.8 IBU");
      const currentForecast = hops()!.querySelector(".forecasts");
      expect(currentForecast).toBeTruthy();
      await updateHass(100);
      expect(previews()).toEqual([20]);
      expect(hops()!.querySelector(".forecasts")).toBe(currentForecast);
      expect(grams()?.value).toBe("20");
      expect(button("Find hop doses")).toHaveProperty("disabled", false);
      expect(button("Calculate IBU range")).toHaveProperty("disabled", false);
      expect(hops()?.textContent).toContain("F 0.9773");
      expect(hops()?.textContent).toContain("28.12 L");
      expect(hops()?.textContent).toContain("3.46 L");
      expect(hops()?.textContent).toContain("F 0.9804");
      expect(hops()?.textContent).toContain("Purchase 11/15/2026");
      expect(hops()?.textContent).toContain("12/02/2026");
      expect(hops()?.textContent).not.toContain(id);
      expect(hops()?.textContent).not.toContain(ekgId);
      expect(
        callWS.mock.calls.find(([r]) => r.type.endsWith("/preview_hop_calculation"))?.[0],
      ).toMatchObject({
        additions: [
          { package_id: id, grams: 20 },
          { package_id: ekgId, grams: 15 },
        ],
      });

      card.hass = { ...context, locale: { number_format: "decimal_comma" } };
      await nextTick();
      expect(hops()?.textContent).toContain("F 0,9773");
      card.hass = { ...context, language: "ru", config: { time_zone: "Pacific/Honolulu" } };
      await nextTick();
      const russian = root.querySelector(".editor .rows");
      expect(russian?.textContent).toContain("F 0,9804");
      expect(russian?.textContent).toContain("11.2026");
      expect(russian?.textContent).toContain("02.12.2026");
      card.hass = context;
      await nextTick();

      for (const [action, release, evidence, nextDose] of [
        ["Find hop doses", () => releaseSearch, "60.1 g", 21],
        ["Calculate IBU range", () => releaseRange, "22.8 IBU · 1/27", 22],
      ] as const) {
        const before = previews();
        button(action)!.click();
        await nextTick();
        expect(button(action)).toHaveProperty("disabled", true);
        await updateHass(10);
        release()!();
        await vi.advanceTimersByTimeAsync(200);
        expect(hops()?.textContent).toContain(evidence);
        await updateHass(10);
        expect(hops()?.textContent).toContain(evidence);
        expect(previews()).toEqual(before);

        button(action)!.click();
        await nextTick();
        await changeDose(String(nextDose));
        await vi.advanceTimersByTimeAsync(200);
        expect(previews()).toEqual(before);
        expect(button("Save")).toHaveProperty("disabled", true);
        button("Save")!.click();
        expect(callWS.mock.calls.filter(([r]) => r.type.includes("save_hop"))).toHaveLength(0);
        release()!();
        await vi.advanceTimersByTimeAsync(0);
        expect(hops()?.textContent).not.toContain(evidence);
        await vi.advanceTimersByTimeAsync(200);
        expect(previews()).toEqual([...before, nextDose]);
        expect(button(action)).toHaveProperty("disabled", false);
        if (nextDose === 21) {
          const factors = [...hops()!.querySelectorAll(".calculation ha-expansion-panel li")]
            .map((node) => node.textContent?.match(/F (0|1)(?![.\d])/u)?.[0])
            .filter(Boolean);
          expect(factors).toEqual(["F 1", "F 0"]);
        } else {
          expect(hops()?.textContent).toContain("F < 0.0001");
          expect(hops()?.textContent).toContain("Aging estimate unavailable");
        }
      }
      const beforePause = callWS.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      await updateHass(50);
      expect(hops()?.textContent).toContain("22.8 IBU");
      expect(callWS.mock.calls).toHaveLength(beforePause);
      expect(previews()).toEqual([20, 21, 22]);
      expect(callWS.mock.calls.filter(([r]) => r.type.includes("search_hop"))).toHaveLength(2);
      expect(callWS.mock.calls.filter(([r]) => r.type.includes("range_hop"))).toHaveLength(2);
      const advance = () => vi.advanceTimersByTimeAsync(210);
      const previewRequests = () =>
        callWS.mock.calls.flatMap(([request]) =>
          request.type.endsWith("/preview_hop_calculation") ? [request] : [],
        );
      const expectedPreview = (
        grams: number,
        expected_revision: number,
        expected_recipe_revision: number,
      ) => ({
        type: "brewery/batches/preview_hop_calculation",
        batch_id: batch.id,
        expected_revision,
        expected_recipe_revision,
        additions: [{ ...dose, grams }, ekgDose],
        package_revisions: {},
      });
      const holdDose = async () => {
        holdPreview = true;
        releasePreview = undefined;
        await changeDose("23");
        await advance();
        expect(releasePreview).toBeDefined();
        return releasePreview!;
      };
      const stale = await holdDose();
      await changeDose("24");
      await advance();
      expect(previews()).toEqual([20, 21, 22, 23]);
      stale();
      await vi.advanceTimersByTimeAsync(0);
      expect(hops()?.textContent).not.toContain("33.3 IBU");
      expect(hops()?.textContent).not.toContain("12/23/2026");
      holdPreview = true;
      releasePreview = undefined;
      await advance();
      expect(hops()!.querySelector(".forecasts")).toBeNull();
      expect(releasePreview).toBeDefined();
      releasePreview!();
      await advance();
      expect(previewRequests()).toEqual(
        [20, 21, 22, 23, 24].map((grams) => expectedPreview(grams, 1, 1)),
      );
      expect(hops()?.textContent).toContain("44.4 IBU");
      expect(hops()?.textContent).toContain("12/24/2026");

      const oldRevision = await holdDose();
      const replacement = Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: socket.subscribeMessage,
      });
      revision = 2;
      recipeRevision = 3;
      const newPin = {
        ...pinned,
        evaluated_on: "2026-12-03",
        aging: { factor: 0.9803940892907503 },
      };
      initialPins = { ...initialPins, [id]: newPin };
      saved = { additions: [dose, ekgDose], packages: initialPins };
      card.hass = { ...context, connection: replacement };
      await advance();
      expect(button("Keep draft with current batch")).toBeDefined();
      oldRevision();
      await advance();
      expect(hops()?.textContent).not.toContain("33.3 IBU");
      expect(previews()).toEqual([20, 21, 22, 23, 24, 23]);
      button("Keep draft with current batch")!.click();
      await advance();
      expect(previews()).toHaveLength(6);
      expect(button("Confirm pinned passport")).toBeDefined();
      await changeDose("24");
      button("Confirm pinned passport")!.click();
      await advance();
      expect(previewRequests().slice(-1)).toEqual([expectedPreview(24, 2, 3)]);
      expect(previews()).toHaveLength(7);
      expect(hops()?.textContent).toContain("44.4 IBU");

      const offline = await holdDose();
      replacement.connected = false;
      replacement.dispatchEvent(new Event("disconnected"));
      offline();
      await advance();
      expect(hops()?.textContent).not.toContain("33.3 IBU");
      expect(previews()).toHaveLength(8);
      replacement.connected = true;
      replacement.dispatchEvent(new Event("ready"));
      await advance();
      expect(previewRequests().slice(8)).toEqual([expectedPreview(23, 2, 3)]);
      expect(hops()?.textContent).toContain("33.3 IBU");

      for (const exit of ["cancel", "readonly", "other user"]) {
        holdPreview = true;
        releasePreview = undefined;
        await changeDose("24");
        await advance();
        expect(releasePreview).toBeDefined();
        const count = previews().length;
        if (exit === "cancel") button("Cancel")!.click();
        else
          card.hass = {
            ...context,
            connection: replacement,
            user: exit === "readonly" ? undefined : { id: "brewer-b", is_admin: false },
          };
        releasePreview!();
        await advance();
        expect(hops()?.textContent ?? "").not.toContain("44.4 IBU");
        expect(grams()).toBeFalsy();
        expect(previews()).toHaveLength(count);
        if (exit === "readonly") {
          await openTechnology(false);
          await advance();
          expect(previews()).toHaveLength(count);
          card.hass = { ...context, connection: replacement };
          await advance();
          await openTechnology();
        }
        if (exit === "other user") await openTechnology();
        editHopPlan()!.click();
        await advance();
        expect(previewRequests().slice(count)).toEqual([expectedPreview(20, 2, 3)]);
      }
      expect(callWS.mock.calls.filter(([r]) => r.type.includes("save_hop"))).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
    return;
  }
  if (exact) {
    await waitForUi(() => expect(hops()?.textContent).toContain("21.3 IBU"));
    expect(button("Apply label doses")).toBeUndefined();
    expect(button("Apply aged doses")).toBeUndefined();
    expect(callWS.mock.calls.filter(([r]) => r.type.includes("search_hop"))).toHaveLength(0);
    button("Find hop doses")!.click();
    await waitForUi(() => expect(releaseSearch).toBeDefined());
    expect(button("Find hop doses")).toHaveProperty("disabled", true);
    releaseSearch!();
    await waitForUi(() => expect(hops()?.textContent).toContain("48 g"));
    const applyButtons = [...hops()!.querySelectorAll<HTMLElement>(".recommendation ha-button")];
    expect(applyButtons).toHaveLength(neutral ? 1 : 0);
    expect(hops()?.textContent).toContain(
      neutral ? "Expected kettle residual included at 20 °C" : "Kettle residual is unaccounted for",
    );
    expect(hops()?.textContent).toContain("42 days after yeast pitch");
    expect(hops()?.textContent).toContain("2.082 L/min");
    expect(hops()?.textContent).toContain("Dry sugar volume is estimated at 0.63 L per kg");
    expect(hops()?.textContent).toContain("assumes pellets");
    if (neutral) {
      const row = hops()?.querySelector(".dose-comparison tbody tr");
      expect(row?.querySelector("th")?.textContent).toContain("Cascade");
      expect(row?.querySelector(".label > span:last-child")?.textContent?.trim()).toBe("20 g");
      expect(row?.querySelector(".aged > span:last-child")?.textContent?.trim()).toBe(
        scenario.includes("lower") ? "0.003 g" : "20.1 g",
      );
      expect(hops()?.querySelector(".calculation ha-expansion-panel")?.textContent).toContain(
        "0.12 L",
      );
      expect(applyButtons[0]).toBe(button("Apply doses"));
    } else {
      expect(hops()?.textContent).toContain("Search: Calculation budget exhausted");
      expect(button("Apply aged doses")).toBeUndefined();
      if (cap && !improves) {
        expect(doseCells()[0]).toEqual(["20 g", "20 g Reserve", "20 g"]);
      } else {
        expect(doseCells()[0][2]).toMatch(/30 g\s*Reserve/);
      }
    }
    if (cap) {
      expect(hops()?.textContent?.includes("Doses at the limit get closer")).toBe(improves);
    }
    applyButtons[0]?.click();
    await nextTick();
    expect(grams()?.value).toBe("20");
  }
  if (manualFallback) {
    await waitForUi(() => expect(hops()?.textContent).toContain("extract volume contribution"));
    expect(hops()?.querySelector(".bitterness")?.textContent).not.toContain("0 IBU");
    const calculations = () =>
      callWS.mock.calls.flatMap(([request]) =>
        request.type.endsWith("_hop_calculation") ? [request.type.split("/").at(-1)] : [],
      );
    const calculation = hops()!.querySelector(".calculation")!;
    expect(calculation.textContent).not.toContain("Dose search has not been run.");
    expect(calculation.textContent).not.toContain("Alternatives unavailable");
    expect(calculations()).toEqual(["preview_hop_calculation"]);
    for (const fail of [true, false]) {
      const priorError = [...calculation.querySelectorAll('[role="status"]')].find((node) =>
        node.textContent?.includes("Calculation unavailable"),
      );
      failSearch = fail;
      releaseSearch = undefined;
      button("Find hop doses")!.click();
      await waitForUi(() => expect(releaseSearch).toBeDefined());
      expect(button("Find hop doses")).toHaveProperty("disabled", true);
      expect(calculation.getAttribute("aria-busy")).toBe("true");
      if (!fail) {
        expect(priorError).toBeTruthy();
        expect(priorError?.isConnected).toBe(true);
        expect(priorError?.textContent).toContain("Calculation unavailable");
      }
      expect(calculation.textContent).not.toContain("Dose search has not been run");
      expect(calculation.textContent).not.toContain("Alternatives unavailable");
      releaseSearch!();
      await waitForUi(() => expect(button("Find hop doses")).toHaveProperty("disabled", false));
      if (fail) {
        expect(hops()?.textContent).toContain("Calculation unavailable");
        expect(calculation.textContent).not.toContain("Alternatives unavailable");
      } else {
        expect(calculation.textContent).toContain("Alternatives unavailable");
      }
      expect(button("Apply label doses")).toBeUndefined();
      expect(button("Apply aged doses")).toBeUndefined();
      expect(doseCells()).toEqual([]);
    }
    expect(calculations()).toEqual([
      "preview_hop_calculation",
      "search_hop_calculation",
      "search_hop_calculation",
    ]);
    for (const reason of [
      "Original gravity is missing",
      "Planned pre-boil volume is missing",
      "No cooling method",
    ])
      expect(hops()?.querySelector(".calculation")?.textContent?.split(reason)).toHaveLength(2);
    vi.useFakeTimers();
    try {
      const currentResults = calculation.textContent;
      const beforePause = callWS.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calculation.textContent).toBe(currentResults);
      expect(callWS.mock.calls).toHaveLength(beforePause);
    } finally {
      vi.useRealTimers();
    }
  }
  const rangeCalls = () => callWS.mock.calls.filter(([r]) => r.type.includes("range_hop"));
  if (delayedRead) {
    await waitForUi(() => expect(button("Calculate IBU range")).toHaveProperty("disabled", false));
    expect(rangeCalls()).toHaveLength(0);
    button("Calculate IBU range")!.click();
    await waitForUi(() => expect(releaseRange).toBeDefined());
    expect(button("Calculate IBU range")).toHaveProperty("disabled", true);
    expect(hops()?.querySelector(".calculation")?.getAttribute("aria-busy")).toBe("true");
  }
  if (!neutral) {
    grams()!.value = manualFallback ? "31,543219" : "31,5";
    grams()!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  }
  if (liveSelection || (firstPin && !withPreview)) {
    button(changedPin ? "Replace package" : "Choose package")!.click();
    const passportChoice = () =>
      root.querySelector<HTMLElement>("ha-list-item-button.passport-choice");
    await waitForUi(() => expect(passportChoice()).toBeTruthy());
    passportChoice()!.click();
    await nextTick();
  }
  if (previewFirstPin) {
    expect(planned_at.slice(0, 10)).toBe("2026-07-12");
    expect(localPlannedAt.slice(0, 10)).toBe(firstPinSnapshot.evaluated_on);
    await waitForUi(() => {
      expect(hops()?.textContent).toContain("Aging estimated on 07/13/2026");
      expect(hops()?.textContent).toContain("F 0.9951");
    });
    const beforeReselect = callWS.mock.calls.filter(([r]) =>
      r.type.includes("hop_calculation"),
    ).length;
    button("Replace package")!.click();
    const samePackage = () =>
      root.querySelector<HTMLElement>("ha-list-item-button.passport-choice");
    await waitForUi(() => expect(samePackage()).toBeTruthy());
    samePackage()!.click();
    await nextTick();
    expect(hops()?.textContent).toContain("F 0.9951");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      vi.useRealTimers();
    }
    expect(callWS.mock.calls.filter(([r]) => r.type.includes("hop_calculation"))).toHaveLength(
      beforeReselect,
    );

    button("Choose package")!.click();
    await waitForUi(() => expect(samePackage()).toBeTruthy());
    samePackage()!.click();
    await waitForUi(() => expect(hops()?.querySelectorAll(".dose .decimal input")).toHaveLength(2));
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));

    async function chooseNewRevision(revision: number, aa: number, factor: number) {
      newPinRevision = revision;
      newPinRequest.package_revisions[id] = revision;
      livePassport = { ...passport, facts: { ...passport.facts, declared_aa_pct: aa } };
      firstPinPlan = {
        ...firstPinPlan,
        packages: {
          [id]: {
            ...firstPinSnapshot,
            passport: livePassport,
            aging: { ...firstPinSnapshot.aging, factor },
          },
        },
      };
      button("Replace package")!.click();
      await waitForUi(() => expect(samePackage()).toBeTruthy());
      samePackage()!.click();
      await nextTick();
    }

    await chooseNewRevision(8, 10, 0.9);
    await waitForUi(() => expect(releasePreviousRevision).toBeDefined());
    await chooseNewRevision(9, 11, 0.8);
    expect([...hops()!.querySelectorAll(".dose")].map((row) => row.textContent)).toEqual([
      expect.stringContaining("Label AA 11 %"),
      expect.stringContaining("Label AA 11 %"),
    ]);
    releasePreviousRevision!();
    await waitForUi(() => expect(hops()?.textContent).toContain("F 0.8"));
    expect(hops()?.textContent).not.toContain("F 0.9");
    button("Save")!.click();
    await waitForUi(() => expect(hops()?.textContent).toContain("F 0.81"));
    expect(hops()?.textContent).toContain("Aging estimated on 07/12/2026");
    expect(callWS.mock.calls.filter(([r]) => r.type.endsWith("/save_hop_plan"))).toHaveLength(1);
    expect(callWS.mock.calls.filter(([r]) => /search_hop|range_hop/.test(r.type))).toEqual([]);
  }
  if (withPreview) {
    await waitForUi(() =>
      expect(hops()?.textContent).toContain("Packages were assessed on different dates"),
    );
    button("Cancel")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    dateMoved = true;
    revision++;
    const reads = () => callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get");
    const beforeMove = reads().length;
    socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(reads()).toHaveLength(beforeMove + 1));
    await waitForUi(() => expect(editHopPlan()).toHaveProperty("disabled", false));
    const writes = () =>
      callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/save_hop_plan");
    const previewsBeforeMove = agingRequestCount;
    editHopPlan()!.click();
    await waitForUi(() => expect(hops()?.textContent).toContain("Aging estimated on 07/21/2026"));
    expect(agingRequestCount).toBe(previewsBeforeMove + 1);
    expect(grams()?.value).toBe("20");
    expect(hops()?.querySelector(".calculation")?.textContent).toContain("21 IBU");
    expect(hops()?.querySelector(".calculation")?.textContent).toContain("22.8 IBU");
    expect(hops()?.textContent).toContain("F 0.95");
    expect(hops()?.textContent).toContain("F 0.96");
    button("Cancel")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
    expect(writes()).toHaveLength(0);
    expect(saved?.packages).toEqual({ [id]: pinned, [ekgId]: ekgPin });
    expect(saved?.forecast).toEqual(previousForecast);
    editHopPlan()!.click();
    await waitForUi(() => expect(grams()?.value).toBe("20"));
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
    const beforeHeldRange = agingRequestCount;
    button("Calculate IBU range")!.click();
    await waitForUi(() => expect(releaseRange).toBeDefined());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      grams()!.value = "31,5";
      grams()!.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
      expect(agingRequestCount).toBe(beforeHeldRange);
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(hops()?.querySelector(".editor")?.textContent).not.toContain("F 0.95");
      button("Save")!.click();
      expect(writes()).toHaveLength(0);
      releaseRange!();
      await vi.advanceTimersByTimeAsync(0);
      expect(button("Save")).toHaveProperty("disabled", true);
      await vi.advanceTimersByTimeAsync(200);
      expect(agingRequestCount).toBe(beforeHeldRange + 1);
      expect(button("Save")).toHaveProperty("disabled", false);
      expect(hops()?.textContent).not.toContain("99 IBU");
    } finally {
      vi.useRealTimers();
    }
    expect(hops()?.querySelector(".calculation ha-expansion-panel")?.textContent).toContain(
      "Aging estimated on 07/21/2026",
    );
    expect(hops()?.querySelector(".editor-additions")?.textContent).not.toContain(
      "Aging estimated on",
    );
    expect(callWS.mock.calls.filter(([r]) => /search_hop|range_hop/.test(r.type))).toHaveLength(1);
  }
  if (delayedRead) {
    releaseRange!();
    await waitForUi(() => expect(button("Calculate IBU range")).toHaveProperty("disabled", false));
    expect(hops()?.textContent).not.toContain("Raw material scenarios");
    expect(rangeCalls()).toHaveLength(1);
  }
  if (exact) {
    await waitForUi(() => expect(hops()?.textContent).toContain("22.8 IBU"));
    expect(callWS.mock.calls.filter(([r]) => r.type.includes("search_hop"))).toHaveLength(1);
    expect(callWS.mock.calls.filter(([r]) => r.type.includes("save_hop"))).toHaveLength(0);
  }
  if (delayedRead) {
    releaseRange = undefined;
    button("Calculate IBU range")!.click();
    await waitForUi(() => expect(releaseRange).toBeDefined());
    releaseRange!();
    await waitForUi(() => expect(hops()?.textContent).toContain("22.8 IBU · 1/27"));
  }
  if (unavailableRange) {
    await waitForUi(() => expect(button("Calculate IBU range")).toHaveProperty("disabled", false));
    button("Calculate IBU range")!.click();
    await waitForUi(() => expect(releaseRange).toBeDefined());
    releaseRange!();
    await waitForUi(() =>
      expect(hops()?.querySelector(".calculation ha-expansion-panel")?.textContent).toContain(
        expectedRange.coverage,
      ),
    );
  }
  await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
  if (firstPin && !withPreview && !previewFirstPin) {
    expect(hops()?.querySelector(".editor")?.textContent).not.toContain("Aging estimated on");
  }
  if (delayedRead) {
    root.getElementById("batch-tab-overview")!.click();
    await waitForUi(() => expect(recovery()).toBeTruthy());
    recovery()!.click();
    await waitForUi(() => expect(root.activeElement).toBe(hops()?.querySelector("h3")));
    expect(grams()?.value).toBe("31,5");
  }
  button("Save")!.click();
  if ((liveSelection || lostAck || firstPin) && !partialAckMismatch) {
    await waitForUi(() => expect(button("Check save")).toBeTruthy());
    if (unknownCoverage) {
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(button("Cancel")).toHaveProperty("disabled", true);
      holdUserRead = true;
      button("Check save")!.click();
      await waitForUi(() => expect(switchUserRead).toBeDefined());
      const replacement = Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      });
      staleUserRead = true;
      card.hass = {
        ...context,
        connection: replacement,
        user: { id: "brewer-b", is_admin: false },
      };
      await openTechnology();
      expect(grams()).toBeFalsy();
      expect(editHopPlan()).toHaveProperty("disabled", true);
      expect(button("Check batch state")).toBeUndefined();
      await waitForUi(() => expect(button("Check save")).toHaveProperty("disabled", false));
      button("Check save")!.click();
      await waitForUi(() => expect(hops()?.textContent).toContain("Could not read the batch"));
      switchUserRead!();
      await nextTick();
      expect(editHopPlan()).toHaveProperty("disabled", true);
      expect(grams()).toBeFalsy();
      expect(callWS.mock.calls.filter(([r]) => r.type.includes("save_hop"))).toHaveLength(1);
      staleUserRead = false;
    }
    if (delayedRead) {
      root.getElementById("batch-tab-ingredients")!.click();
      await waitForUi(() => expect(recovery()).toBeTruthy());
      const requests = callWS.mock.calls.length;
      recovery()!.click();
      await waitForUi(() => expect(root.activeElement).toBe(button("Check save")));
      expect(grams()?.value).toBe("31,5");
      expect(callWS.mock.calls).toHaveLength(requests);
    }
    button("Check save")!.click();
    if (delayedRead) {
      await waitForUi(() => expect(releaseRead).toBeDefined());
      expect(grams()).toHaveProperty("disabled", true);
      expect(grams()?.value).toBe("31,5");
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(button("Cancel")).toHaveProperty("disabled", true);
      expect(callWS.mock.calls.filter(([r]) => r.type.includes("save_hop"))).toHaveLength(1);
      socket.connected = false;
      socket.dispatchEvent(new Event("disconnected"));
      await nextTick();
      socket.connected = true;
      socket.dispatchEvent(new Event("ready"));
      await nextTick();
      expect(grams()).toHaveProperty("disabled", true);
      releaseRead!();
      await waitForUi(() => expect(grams()).toBeFalsy());
      expect(button("Check save")).toBeUndefined();
    }
  }
  if (liveSelection) {
    await waitForUi(() => expect(button("Keep draft with current batch")).toBeTruthy());
    button("Keep draft with current batch")!.click();
    await waitForUi(() => expect(button("Confirm pinned passport")).toBeTruthy());
    expect(hops()?.textContent).toContain("Label AA 9 %");
    expect(hops()?.textContent).toContain("Label AA 12 %");
    if (changedPin) {
      const compared = hops()!.querySelector(".dose .pin-conflict")!;
      const oldEstimate = compared.querySelector(".previous-pin")!;
      const newEstimate = compared.querySelector(".current-pin")!;
      for (const fact of ["2024", "US", "10/2026", "11/15/2026"])
        expect(oldEstimate.textContent).toContain(fact);
      for (const fact of ["2025", "GB", "11/2026", "12/03/2026"])
        expect(newEstimate.textContent).toContain(fact);
      expect(oldEstimate.textContent).toContain("12/01/2026");
      expect(newEstimate.textContent).toContain("12/03/2026");
      for (const [locale, oldFactor, newFactor] of [
        [undefined, "0.9773", "0.9804"],
        [{ number_format: "decimal_comma" }, "0,9773", "0,9804"],
      ] as const) {
        card.hass = { ...context, locale };
        await nextTick();
        expect(oldEstimate.textContent).toContain(`F ${oldFactor}`);
        expect(newEstimate.textContent).toContain(`F ${newFactor}`);
        expect(oldEstimate.textContent).toContain("12/01/2026");
        expect(newEstimate.textContent).toContain("12/03/2026");
      }
    } else {
      expect(hops()?.textContent).toContain("F 0.9804");
      expect(hops()?.textContent).toContain("Aging estimated on 12/03/2026");
    }
    expect(grams()?.value).toBe("31,5");
    expect(button("Save")).toHaveProperty("disabled", true);
    button("Confirm pinned passport")!.click();
    await waitForUi(() => expect(button("Save")).toHaveProperty("disabled", false));
    expect(hops()?.textContent).not.toContain("Label AA 9 %");
    expect(hops()?.textContent).not.toContain(id);
    expect(grams()?.value).toBe("31,5");
    button("Save")!.click();
    await waitForUi(() => expect(grams()).toBeFalsy());
  } else if (
    scenario === "other plan" ||
    partialAckMismatch ||
    scenario === "different pinned aging after lost ACK" ||
    scenario === "different unavailable range reason after lost ACK" ||
    scenario === "absent rather than accepted unavailable range after lost ACK" ||
    (firstPin && !withPreview && !previewFirstPin)
  ) {
    await waitForUi(() => expect(hops()?.textContent).toContain("Planning data changed"));
    expect(grams()?.value).toBe("31,5");
  } else {
    if (scenario === "lost read") {
      await waitForUi(() => expect(button("Check save")).toBeTruthy());
      staleAck = true;
      button("Check save")!.click();
      await waitForUi(() => expect(hops()?.textContent).toContain("Could not read the batch"));
      expect(button("Save")).toHaveProperty("disabled", true);
      expect(grams()?.value).toBe("31,5");
      button("Check save")!.click();
    }
    await waitForUi(() => expect(grams()).toBeFalsy());
  }
  if (scenario === "same unavailable range after lost ACK" || manualFallback) {
    const accepted = () => hops()?.querySelector(".hop-summary .range-result");
    if (manualFallback) {
      expect(accepted()).toBeFalsy();
    } else {
      await waitForUi(() => expect(accepted()?.textContent).toContain("IBU range unavailable"));
      expect(accepted()?.textContent).toContain("Checked 0 scenarios, total unknown");
      expect(hops()?.textContent).toContain("Hop plan save confirmed");
      expect(accepted()?.querySelector(".scale")).toBeNull();
    }
  }
  if (withPreview) {
    expect(saved).toEqual({
      basis: firstPinPlan.basis,
      forecast,
      additions: [{ ...dose, grams: 31.5 }, ekgDose],
      packages: { [id]: refreshedCascade, [ekgId]: refreshedEkg },
    });
    editHopPlan()!.click();
    await waitForUi(() => {
      expect(grams()?.value).toBe("31.5");
      expect(hops()?.querySelectorAll(".calculation .addition-basis ul")).toHaveLength(2);
    });
    const basis = hops()?.querySelector(".calculation ha-expansion-panel");
    expect(basis?.textContent).toMatch(/Cascade.*07\/21\/2026.*F 0\.95/s);
    expect(basis?.textContent).toMatch(/East Kent Golding.*07\/21\/2026.*F 0\.96/s);
    expect(hops()?.textContent).not.toContain("Packages were assessed on different dates");
    expect(basis?.textContent).toContain("Aging estimated on 07/21/2026");
    expect(hops()?.querySelector(".editor-additions")?.textContent).not.toContain(
      "Aging estimated on",
    );
  }
  if (partialAckMismatch) {
    expect(saved?.packages).not.toEqual(firstPinPlan.packages);
    expect(hops()?.textContent).not.toContain("Hop plan save confirmed");
  } else if (previewFirstPin) {
    expect(saved).toEqual(firstPinPlan);
    expect(hops()?.textContent).toContain("Hop plan save confirmed");
    expect(editHopPlan()).toHaveProperty("disabled", false);
    expect(button("Check save")).toBeUndefined();
    expect(
      callWS.mock.calls.flatMap(([r]) =>
        r.type === "brewery/batches/preview_hop_calculation" && r.package_revisions?.[id]
          ? [r.package_revisions[id]]
          : [],
      ),
    ).toEqual([7, 7, 8, 9, 9]);
    expect(
      callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/save_hop_plan"),
    ).toHaveLength(2);
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(2);
  }
  const calls = callWS.mock.calls
    .map(([request]) => request.type)
    .filter((type) => type.includes("hop") || type === "brewery/batches/get");
  expect(calls.slice(calls.indexOf("brewery/batches/save_hop_plan"))).toEqual([
    "brewery/batches/save_hop_plan",
    ...(previewFirstPin
      ? ["brewery/batches/preview_hop_calculation", "brewery/batches/save_hop_plan"]
      : []),
    "brewery/batches/get",
    ...(scenario === "lost read" ? Array(2).fill("brewery/batches/get") : []),
    ...(delayedRead ? ["brewery/batches/get"] : []),
    ...(unknownCoverage ? Array(3).fill("brewery/batches/get") : []),
    ...(withPreview ? ["brewery/batches/preview_hop_calculation"] : []),
    ...(liveSelection
      ? [
          "brewery/batches/preview_hop_calculation",
          "brewery/batches/save_hop_plan",
          "brewery/batches/get",
        ]
      : []),
  ]);
  if (delayedRead) {
    expect(recovery()).toBeUndefined();
    root.querySelector<HTMLElement>(".navigation > ha-button")!.click();
    await waitForUi(() => expect(batchRow()).toBeTruthy());
  }
}

it.each(["active", "completed", "cancelled"] as const)(
  "closes an open reschedule editor when the refreshed batch is %s",
  async (status) => {
    const planned_at = "2026-12-10T12:15:00Z";
    const planned = {
      batch_id: "batch-reschedule",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at,
      status: "planned",
      revision: 1,
    };
    let started = false;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [started ? { ...planned, status, revision: 2 } : planned];
        case "brewery/batches/get":
          return started
            ? {
                batch: {
                  id: planned.batch_id,
                  brew: {
                    planned_at,
                    started_at: planned_at,
                    recipe: stout.recipe,
                    journal:
                      status === "cancelled"
                        ? [{ type: "transition", to: "cancelled", occurred_at: planned_at }]
                        : [],
                  },
                },
                revision: 2,
                completed_brew: status === "completed",
              }
            : {
                batch: { id: planned.batch_id, brew: { recipe_id: "stout", planned_at } },
                revision: 1,
                edit_form: { schema: planningSchema, data: { planned_at: "2026-12-10T12:15:00" } },
              };
        case "brewery/brews/get":
          return brewSnapshot({ batch_id: planned.batch_id, revision: 2, stage: status });
        case "brewery/brews/report":
          return brewReport(2, { batch_id: planned.batch_id });
        default:
          throw new Error(type);
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      async subscribeMessage<T>(receive: (value: T) => void, request: { type: string }) {
        if (request.type === "brewery/brews/subscribe")
          receive({ ...completedBrewWithNote(planned.batch_id, ""), revision: 2 } as T);
        return async () => {};
      },
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const client = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      config: { time_zone: "UTC" },
      connection,
    };
    card.hass = { ...client, user: { is_admin: false } };
    const root = card.shadowRoot!;
    const dateSummary = () => root.querySelector<HTMLTimeElement>(".batch-calendar time");
    const action = () =>
      [...root.querySelectorAll<HTMLButtonElement>("ha-dropdown-item")].find(
        (button) => button.textContent?.trim() === "Reschedule",
      );
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    await waitForUi(() => expect(row()).toBeTruthy());
    row()!.click();
    await waitForUi(() => expect(dateSummary()?.dateTime).toBe(planned_at));
    expect(action()).toBeUndefined();

    card.hass = { ...client, user: { is_admin: true } };
    await waitForUi(() => expect(action()).toBeTruthy());
    selectMenuItem(action()!);
    await waitForUi(() => expect(root.querySelector("form")).toBeTruthy());
    const staleForm = root.querySelector("form")!;

    started = true;
    connection.dispatchEvent(new Event("disconnected"));
    connection.dispatchEvent(new Event("ready"));

    await waitForUi(() => {
      expect(root.querySelector<HTMLTimeElement>(".historical-date time")?.dateTime).toBe(
        planned_at,
      );
      expect(root.querySelector("form")).toBeNull();
      expect(action()).toBeUndefined();
    });
    staleForm.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/reschedule")).toEqual(
      [],
    );
  },
);

it.each(["start", "user unavailable", "late rejection", "late success"] as const)(
  "does not reuse the reschedule editor after %s",
  async (scenario) => {
    const batch_id = "batch-reschedule";
    const original = "2026-12-10T12:15:00Z";
    const changed = "2026-12-11T13:30:00+00:00";
    let planned_at = original;
    let revision = 1;
    let started = false;
    const pending = Promise.withResolvers<unknown>();
    const callWS = vi.fn(async (request: { type: string }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [
            {
              batch_id,
              recipe_id: "stout",
              recipe_name: "Dry stout",
              status: started ? "active" : "planned",
              planned_at,
              revision,
            },
          ];
        case "brewery/batches/get":
          return {
            batch: {
              id: batch_id,
              brew: started
                ? { planned_at, started_at: original, recipe: stout.recipe }
                : { planned_at, recipe_id: "stout" },
            },
            revision,
            ...(started
              ? {}
              : {
                  edit_form: {
                    schema: planningSchema,
                    data: { planned_at: planned_at.slice(0, 19) },
                  },
                }),
          };
        case "brewery/batches/reschedule":
          return pending.promise;
        default:
          throw new Error(request.type);
      }
    });
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    const client = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      config: { time_zone: "UTC" },
      connection,
    };
    const card = mountCatalog(client.callWS, true);
    const setAdmin = (is_admin: boolean) => {
      card.hass = { ...client, user: is_admin ? { is_admin } : undefined };
    };
    setAdmin(true);
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    const button = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>("button, ha-button, ha-dropdown-item")].find(
        (item) => item.textContent?.trim() === label,
      );
    const reads = () => callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/get");
    const moves = () =>
      callWS.mock.calls
        .map(([request]) => request)
        .filter(({ type }) => type === "brewery/batches/reschedule");
    const expectSummary = (date: string) => {
      expect(root.querySelector("form")).toBeNull();
      expect(root.querySelector<HTMLTimeElement>(".batch-calendar time")?.dateTime).toBe(date);
    };

    await waitForUi(() => expect(row()).toBeTruthy());
    row()!.click();
    await waitForUi(() => expect(button("Reschedule")?.disabled).toBe(false));
    selectMenuItem(button("Reschedule")!);
    const input = () => root.querySelector<HTMLInputElement>('input[id$="-planned_at"]');
    await waitForUi(() => expect(input()).toBeTruthy());
    input()!.value = changed.slice(0, 16);
    input()!.dispatchEvent(new Event("input"));
    await nextTick();
    const form = root.querySelector("form")!;
    const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
    const expectedRequests =
      scenario === "user unavailable"
        ? []
        : [
            {
              type: "brewery/batches/reschedule",
              batch_id,
              expected_revision: 1,
              planned_at: changed,
            },
          ];
    if (scenario !== "user unavailable") {
      submit();
      await waitForUi(() => {
        expect(moves()).toEqual(expectedRequests);
        expect(form.querySelector(".confirm")).toHaveProperty("disabled", true);
      });
      expect(reads()).toHaveLength(1);
    }

    if (scenario === "start") {
      started = true;
      revision = 2;
      pending.reject({ code: "planning_conflict" });
      await waitForUi(() => {
        expect(reads()).toHaveLength(2);
        expectSummary(original);
      });
      expect(button("Reschedule")).toBeUndefined();
      expect(button("Retry")).toBeUndefined();
    } else {
      if (scenario === "late success") {
        // The server accepted the write before the role changed. Only delivery is delayed.
        planned_at = changed;
        revision = 2;
      }
      setAdmin(false);
      await waitForUi(() => expectSummary(original));
      expect(button("Reschedule")).toBeUndefined();
      submit();
      await nextTick();
      expect(moves()).toEqual(expectedRequests);

      if (scenario === "late success") {
        pending.resolve({ revision, batch: { id: batch_id, brew: { planned_at } } });
        await waitForUi(() => expectSummary(changed));
        expect(reads()).toHaveLength(2);
      } else if (scenario === "late rejection") {
        const alert = () => root.querySelector('ha-alert[role="alert"][alert-type="error"]');
        expect(alert()).toBeNull();
        pending.reject({ code: "unauthorized" });
        await waitForUi(() => expect(alert()).toBeTruthy());
        expectSummary(original);
      }
      setAdmin(true);
      await waitForUi(() => expect(button("Reschedule")?.disabled).toBe(false));
      expectSummary(planned_at);
      expect(reads()).toHaveLength(scenario === "late success" ? 2 : 1);
    }

    submit();
    await nextTick();
    expect(moves()).toEqual(expectedRequests);
  },
);

it.each(["same host", "late ACK", "lost ACK"])(
  "commits inline pH and keeps reverted cooling and the start barrier with %s",
  async (mode) => {
    const planned = {
      id: "batch-1",
      brew: { recipe_id: "stout", planned_at: "2026-12-10T10:15:00Z" },
    };
    let target = { lower: 5.2, upper: 5.6 };
    const cooling = { chiller_type: "immersion", use_prechiller: true };
    let revision = 1;
    const firstWrite = Promise.withResolvers<void>();
    const callWS = vi.fn(async (request: { type: string; mash_ph_target?: typeof target }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [
            {
              batch_id: planned.id,
              recipe_id: "stout",
              recipe_name: "Dry stout",
              planned_at: planned.brew.planned_at,
              status: "planned",
              revision: 1,
            },
          ];
        case "brewery/batches/preview_grain":
          return noGrainPreview;
        case "brewery/batches/get":
          return {
            author_mash_ph: [{ step: "Mash", at: "start", value: 5.4 }],
            batch: { ...planned, clarifications: { ...cooling, mash_ph_target: target } },
            revision,
            recipe_revision: 1,
            water_plan_status: "accepted",
            start_form: { schema: [], data: {} },
            edit_form: {
              schema: [...mashPhFields, ...coolingSchema],
              data: {
                ...cooling,
                ...mashPhDefaults,
                mash_ph_lower: target.lower,
                mash_ph_upper: target.upper,
              },
            },
          };
        case "brewery/batches/set_mash_ph_target":
          target = request.mash_ph_target!;
          const acknowledged = ++revision;
          if (acknowledged === 2) await firstWrite.promise;
          return { batch: planned, revision: acknowledged };
        default:
          throw new Error(request.type);
      }
    });
    function mount() {
      const card = createBreweryCard();
      card.layout = "panel";
      card.preview = false;
      card.setConfig({ navigation_history: false });
      card.hass = {
        language: "en",
        callWS: callWS as HomeAssistant["callWS"],
        user: { id: `technology-handoff-${mode}`, is_admin: true },
      };
      document.body.append(card);
      return card;
    }
    let card = mount();
    let root = card.shadowRoot!;
    const input = (limit: string) =>
      root.querySelector<HTMLInputElement>(`input[id$="-mash_ph_${limit}"]`)!;
    const enter = (limit: string, value: string) => {
      input(limit).value = value;
      input(limit).dispatchEvent(new Event("input"));
    };
    const writes = () =>
      callWS.mock.calls
        .map(([r]) => r)
        .filter((r) => r.type === "brewery/batches/set_mash_ph_target");
    const focusout = (from: HTMLElement, to: HTMLElement) =>
      from.dispatchEvent(new FocusEvent("focusout", { relatedTarget: to, bubbles: true }));
    await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await waitForUi(() => expect(input("lower")).toBeTruthy());
    const tab = (name: string) => root.getElementById(`batch-tab-${name}`)!;
    const action = (name: string) => waterEditor(root).action(name);
    tab("technology").click();
    expect(writes()).toHaveLength(0);

    enter("lower", "5.25");
    focusout(input("lower"), input("upper"));
    await nextTick();
    expect(writes()).toHaveLength(0);
    enter("upper", "5.7");
    focusout(input("upper"), tab("overview"));
    tab("overview").click();
    await waitForUi(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      expected_revision: 1,
      mash_ph_target: { lower: 5.25, upper: 5.7 },
    });
    expect(action("Start brew").disabled).toBe(true);
    const selector = (name: string) =>
      [
        ...root.querySelectorAll<HTMLElement & { name: string; value: unknown }>("ha-selector"),
      ].find((element) => element.name === name);
    const coolingWrites = () =>
      callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/patch_cooling");
    tab("technology").click();
    await nextTick();
    expect(selector("use_prechiller")?.value).toBe(true);
    changeSelector(selector("chiller_type")!, "none");
    await nextTick();
    expect(
      selector("use_prechiller")?.closest<HTMLElement>("[data-form-field]")?.style.display,
    ).toBe("none");
    changeSelector(selector("chiller_type")!, "immersion");
    await nextTick();
    expect(selector("use_prechiller")?.value).toBe(true);
    expect(coolingWrites()).toHaveLength(0);
    tab("overview").click();
    await nextTick();
    expect(action("Start brew").disabled).toBe(true);
    if (mode !== "same host") {
      const surface = root.querySelector(".card");
      const previous = card;
      card = mount();
      previous.remove();
      root = card.shadowRoot!;
      await waitForUi(() => expect(root.querySelector(".card")).toBe(surface));
      expect(previous.shadowRoot!.querySelector(".card")).toBeNull();
      expect(root.querySelector(".initial")).toBeNull();
      expect(action("Start brew").disabled).toBe(true);
      expect(writes()).toHaveLength(1);
    }
    if (mode === "lost ACK") {
      firstWrite.reject({ code: 3, message: "Connection lost" });
      await waitForUi(() => expect(action("Check the plan")).toBeTruthy());
      expect(action("Start brew").disabled).toBe(true);
      action("Check the plan").click();
    } else firstWrite.resolve();
    await waitForUi(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(1);
    expect(coolingWrites()).toHaveLength(0);
    const saved =
      callWS.mock.results[
        callWS.mock.calls.findLastIndex(([r]) => r.type === "brewery/batches/get")
      ].value;
    expect(await saved).toMatchObject({ batch: { clarifications: cooling } });
    expect(selector("chiller_type")?.value).toBe("immersion");
    expect(selector("use_prechiller")?.value).toBe(true);

    tab("technology").click();
    input("lower").focus();
    enter("lower", "5.3");
    const restore = root.querySelector<HTMLElement>(
      'section[aria-label="Target pH"] ha-icon-button',
    )!;
    const pointer = new Event("pointerdown", { cancelable: true, bubbles: true });
    restore.dispatchEvent(pointer);
    expect(pointer.defaultPrevented).toBe(true);
    focusout(input("lower"), restore);
    restore.click();
    await waitForUi(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({
      expected_revision: 2,
      mash_ph_target: { lower: 5.2, upper: 5.6 },
    });
    focusout(input("lower"), tab("overview"));
    tab("overview").click();
    await waitForUi(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(2);

    tab("technology").click();
    enter("lower", "5.7");
    focusout(input("lower"), input("upper"));
    await nextTick();
    expect(input("lower").getAttribute("aria-invalid")).toBe("false");
    const reference = input("upper")
      .closest("form")!
      .querySelector<HTMLElement>("ha-expansion-panel")!;
    expect(reference).toBeTruthy();
    focusout(input("upper"), mode === "same host" ? reference : tab("overview"));
    await nextTick();
    expect(input("lower").getAttribute("aria-invalid")).toBe("true");
    expect(input("upper").getAttribute("aria-invalid")).toBe("true");
    expect(input("lower").closest("form")?.querySelector('[role="alert"]')?.textContent).toContain(
      "Minimum must be less",
    );
    expect(writes()).toHaveLength(2);
    enter("lower", "5.2");
    enter("upper", "invalid");
    focusout(input("upper"), tab("overview"));
    tab("overview").click();
    await nextTick();
    expect(action("Start brew").disabled).toBe(true);
    expect(writes()).toHaveLength(2);
    tab("technology").click();
    action("Cancel").click();
    await waitForUi(() => expect(action("Start brew").disabled).toBe(false));
    expect(writes()).toHaveLength(2);
  },
);

it("plans a batch and requires a fresh accepted plan after a stale start", async () => {
  const planned = {
    id: "batch-1",
    brew: { recipe_id: "stout", planned_at: "2026-12-09T12:00:42Z" },
    water_plan: {
      mash_water_volume: {
        volume: { value: 18.5, unit: "l" },
        temperature: { value: 20, unit: "C" },
      },
      sparge_water_volume: {
        volume: { value: 0, unit: "l" },
        temperature: { value: 20, unit: "C" },
      },
    },
  };
  const salt = "calcium_chloride_dihydrate";
  let targets = { sulfate: 50, chloride: 34 };
  const mash = {
    masses_g: { [salt]: 1.3 },
    concentrations_mg_l: { calcium: 19.1557, chloride: 33.8914, sulfate: 0 },
    deviations_mg_l: { sulfate: -50, chloride: -0.1086 },
  };
  const quotes = {
    2.5: {
      confirmation: "reserve-2.5",
      mash,
      sparge: {
        masses_g: { [salt]: 0.18 },
        concentrations_mg_l: { calcium: 19.6272, chloride: 34.7256, sulfate: 0 },
        deviations_mg_l: { sulfate: -50, chloride: 0.7256 },
      },
    },
    3.5: {
      confirmation: "reserve-3.5",
      mash,
      sparge: {
        masses_g: { [salt]: 0.25 },
        concentrations_mg_l: { calcium: 19.4714, chloride: 34.45, sulfate: 0 },
        deviations_mg_l: { sulfate: -50, chloride: 0.45 },
      },
    },
  };
  const freshQuote = {
    confirmation: "reserve-3.5-refreshed",
    mash,
    sparge: {
      masses_g: { [salt]: 0.26 },
      concentrations_mg_l: { calcium: 20.2503, chloride: 35.828, sulfate: 0 },
      deviations_mg_l: { sulfate: -50, chloride: 1.828 },
    },
  };
  const rereadAfterWaterRejection = Promise.withResolvers<void>();
  let waterRejectionNeedsRead = false;
  let accepted: (typeof quotes)[keyof typeof quotes] | undefined;
  let cooling: { chiller_type?: string; use_prechiller?: boolean } = {};
  let revision = 1;
  let externalCoolingChange = false;
  let rejectCoolingRefresh = false;
  let coolingReadError = false;
  let coolingReadGate: Promise<void> | undefined;
  const volumes: {
    mash_water_volume: number;
    sparge_water_volume: number;
    sparge_water_reserve_volume?: number;
  } = { mash_water_volume: 18.5, sparge_water_volume: 0 };
  let recipeRevision = 1;
  let rejectNextRead = false;
  let startAvailable = true;
  let rejectWaterSave = true;
  let status = "required";
  let date = "2026-12-09T14:00:00";
  let rejectMove = true;
  const callWS = vi.fn(
    async (request: {
      type: string;
      mineralization?: { confirmation: string };
      sparge_water_reserve_volume?: number;
      chiller_type?: string;
      use_prechiller?: boolean;
      changes?: { chiller_type?: string; use_prechiller?: boolean };
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/recipes/get":
          return stout;
        case "brewery/batches/list":
          return [
            {
              batch_id: planned.id,
              recipe_id: planned.brew.recipe_id,
              recipe_name: "Dry stout",
              planned_at: planned.brew.planned_at,
              status: "planned",
              revision: 1,
            },
          ];
        case "brewery/batches/create_form":
          return batchCreateForm({
            schema: planningSchema,
            data: { mash_water_volume: 20, sparge_water_reserve_volume: 2 },
          });
        case "brewery/batches/preview_grain":
          return noGrainPreview;
        case "brewery/batches/create":
          cooling = { chiller_type: request.chiller_type, use_prechiller: request.use_prechiller };
          return { batch: planned, revision };
        case "brewery/batches/patch_cooling":
          if (externalCoolingChange) {
            externalCoolingChange = false;
            revision++;
            cooling = { chiller_type: "plate", use_prechiller: false };
            rejectNextRead = true;
            throw { code: "planning_conflict" };
          }
          cooling = { ...cooling, ...request.changes };
          if (rejectCoolingRefresh) {
            rejectCoolingRefresh = false;
            coolingReadError = true;
          }
          return { batch: { ...planned, clarifications: cooling }, revision: ++revision };
        case "brewery/batches/get":
          if (waterRejectionNeedsRead) {
            waterRejectionNeedsRead = false;
            await rereadAfterWaterRejection.promise;
          }
          if (coolingReadError) {
            coolingReadError = false;
            throw { code: "planning_unavailable" };
          }
          if (coolingReadGate) await coolingReadGate;
          if (rejectNextRead) {
            rejectNextRead = false;
            throw new Error("Connection lost");
          }
          return {
            batch: {
              ...planned,
              clarifications: cooling,
              water_plan: {
                ...planned.water_plan,
                ...(volumes.sparge_water_reserve_volume === undefined
                  ? {}
                  : {
                      sparge_water_reserve_volume: {
                        volume: { value: volumes.sparge_water_reserve_volume, unit: "l" },
                        temperature: { value: 20, unit: "C" },
                      },
                    }),
                ...(accepted
                  ? {
                      salt_additions: {
                        [salt]: {
                          mash: { value: accepted.mash.masses_g[salt], unit: "g" },
                          sparge: { value: accepted.sparge.masses_g[salt], unit: "g" },
                        },
                      },
                      calculated_profiles_mg_l: {
                        mash: accepted.mash.concentrations_mg_l,
                        sparge: accepted.sparge.concentrations_mg_l,
                      },
                    }
                  : {}),
              },
            },
            preparation_tasks:
              cooling.use_prechiller === true && cooling.chiller_type !== "none"
                ? [{ kind: "freeze_prechiller_ice", recipe_name: stout.recipe.beerjson.name }]
                : [],
            revision,
            recipe_revision: recipeRevision,
            water_targets: targets,
            water_plan_status: status,
            start_form: startAvailable
              ? {
                  data: { instruments: [] },
                  schema: [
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
                            {
                              value: "stevenson_reeves_s1500",
                              label_key: "instruments.stevenson_reeves_s1500.title",
                            },
                            {
                              value: "refractometer_brix_atc_32",
                              label_key: "instruments.refractometer_brix_atc_32.title",
                            },
                            {
                              value: "ph818",
                              label_key: "instruments.ph818.title",
                            },
                            {
                              value: "new_profile",
                              label: "New instrument profile",
                              label_key: "instruments.new_profile.title",
                            },
                          ],
                        },
                      },
                    },
                  ],
                }
              : undefined,
            edit_form: {
              schema: [...planningSchema, ...coolingSchema],
              data: {
                chiller_type: cooling.chiller_type ?? "unspecified",
                use_prechiller: cooling.chiller_type !== "none" && cooling.use_prechiller === true,
                planned_at: date,
                ...volumes,
              },
            },
          };
        case "brewery/batches/set_water_volumes":
          if (request.mineralization && rejectWaterSave) {
            rejectWaterSave = false;
            waterRejectionNeedsRead = true;
            throw { code: "water_plan_outdated" };
          }
          if (request.mineralization) {
            accepted = [...Object.values(quotes), freshQuote].find(
              (quote) => quote.confirmation === request.mineralization?.confirmation,
            );
            if (!accepted) throw new Error("Missing confirmed quote");
            status = "accepted";
          }
          Object.assign(
            volumes,
            Object.fromEntries(Object.entries(request).filter(([field]) => names.includes(field))),
          );
          return { batch: planned, revision: ++revision };
        case "brewery/batches/reschedule":
          if (rejectMove) {
            rejectMove = false;
            revision++;
            throw { code: "planning_conflict" };
          }
          date = "2026-12-10T12:15:00";
          planned.brew.planned_at = "2026-12-10T12:15:00+02:00";
          return { batch: planned, revision: ++revision };
        case "brewery/batches/preview_draft_water_plan": {
          const reserve = request.sparge_water_reserve_volume;
          if (reserve !== 2.5 && reserve !== 3.5) throw new Error("Unexpected reserve");
          return reserve === 3.5 && !rejectWaterSave ? freshQuote : quotes[reserve];
        }
        case "brewery/batches/start":
          if (recipeRevision === 1) {
            targets = { ...targets, sulfate: 51 };
            status = "outdated";
            recipeRevision++;
            throw { code: "planning_conflict" };
          }
          if (recipeRevision === 2) {
            revision++;
            recipeRevision++;
            rejectNextRead = true;
            throw { code: "planning_conflict" };
          }
          return {
            batch: { ...planned, brew: { started_at: "2026-12-10T10:15:00Z" } },
            revision: ++revision,
          };
        case "brewery/brews/get":
          return brewSnapshot({ stage: "preparation" });
        default:
          throw new Error(request.type);
      }
    },
  );
  const socket = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const startHass = (isAdmin: boolean): HomeAssistant => ({
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    user: { id: "brew-0171", is_admin: isAdmin },
    connection: socket,
    config: { time_zone: "Europe/Riga" },
    locale: { number_format: "language", time_format: "24" },
  });
  const mountStartCatalog = (isAdmin = true) => {
    const card = createBreweryCard();
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = startHass(isAdmin);
    document.body.append(card);
    return card;
  };
  const card = mountStartCatalog();
  let root = card.shadowRoot!;
  const button = (label: string, scope: ParentNode = root) =>
    [
      ...scope.querySelectorAll<HTMLElement>(
        "button, ha-button, ha-icon-button, ha-dropdown-item, ha-tab-group-tab",
      ),
    ].find((element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label);
  const click = async (label: string, scope: ParentNode = root) => {
    await waitForUi(() => {
      expect(button(label, scope), label).toBeDefined();
      expect(button(label, scope)).not.toMatchObject({ disabled: true });
    });
    const action = button(label, scope)!;
    const panel = action.closest<HTMLElement>('[role="tabpanel"]');
    if (panel) root.getElementById(panel.getAttribute("aria-labelledby")!)!.click();
    await nextTick();
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    await nextTick();
  };
  const input = (field: string) => root.querySelector<HTMLInputElement>(`input[id$="-${field}"]`)!;
  const enter = (field: string, value: string) => {
    const element = input(field);
    element.value = value;
    element.dispatchEvent(new Event("input"));
  };
  const startForm = () => root.querySelector("fieldset.instruments")?.closest("form");
  const confirm = async () => {
    (startForm() ?? root.querySelector("form"))!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await nextTick();
  };
  const checkDateField = () => {
    const field = input("planned_at");
    const label = root.querySelector<HTMLLabelElement>(`label[for="${field.id}"]`);
    expect(label).toBeTruthy();
    expect(label?.classList.contains("visually-hidden")).toBe(false);
    expect(field.step).toBe("1");
    expect(field.getAttribute("aria-describedby")).toBeNull();
    expect(field.closest("form")?.textContent).not.toContain("Europe/Riga");
  };
  const checkMineralization = (variant: "2.5" | "3.5" | "refreshed") => {
    const tables = root.querySelectorAll("#batch-panel-technology table");
    expect(tables.length).toBeGreaterThan(0);
    const table = tables[tables.length - 1]!;
    expect(
      Array.from(table.querySelectorAll("thead th"), (cell) =>
        (cell.firstElementChild ?? cell).textContent?.trim(),
      ),
    ).toEqual(["Salt", "Mash", "Sparge"]);
    expect(
      Array.from(table.querySelectorAll("tbody tr"), (row) =>
        Array.from(row.children, (cell) => (cell.lastElementChild ?? cell).textContent?.trim()),
      ),
    ).toEqual([
      [
        "Calcium chloride dihydrate",
        "1.3",
        { "2.5": "0.18", "3.5": "0.25", refreshed: "0.26" }[variant],
      ],
    ]);
    const profiles = Array.from(root.querySelectorAll(".ions")).slice(variant === "3.5" ? -1 : -2);
    const mash = ["19", "—", "—", "34", "0", "—"];
    expect(profiles.map((profile) => profile.previousElementSibling?.textContent?.trim())).toEqual(
      variant === "3.5" ? ["Mash and sparge"] : ["Mash water", "Sparge water"],
    );
    expect(
      profiles.map((profile) =>
        Array.from(profile.querySelectorAll("dd"), (cell) => cell.textContent?.trim()),
      ),
    ).toEqual(
      variant === "3.5"
        ? [mash]
        : [mash, ["20", "—", "—", variant === "2.5" ? "35" : "36", "0", "—"]],
    );
    expect(
      Array.from(root.querySelectorAll(".water-warning"), (warning) =>
        warning.textContent?.trim().replace(/\s+/g, " "),
      ),
    ).toEqual([
      "Mash water · Outside tolerance · SO₄²⁻",
      "Sparge water · Outside tolerance · SO₄²⁻",
    ]);
  };
  const calculateAndAccept = async (action: string, rejected = false) => {
    await click(action);
    await waitForUi(() => checkMineralization(rejected ? "2.5" : "refreshed"));
    if (rejected) {
      enter("sparge_water_reserve_volume", "3,5");
      await nextTick();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect((button("Save water preparation") as HTMLButtonElement).disabled).toBe(true);
      await waitForUi(() => checkMineralization("3.5"));
    }
    const requests = (type: string) =>
      callWS.mock.calls.filter(([request]) => request.type === type);
    const readsBeforeSave = requests("brewery/batches/get").length;
    const writesBeforeSave = requests("brewery/batches/set_water_volumes").length;
    const previewsBeforeSave = requests("brewery/batches/preview_draft_water_plan").length;
    await click("Save water preparation");
    if (rejected) {
      await waitForUi(() => {
        expect(root.textContent).toContain("The water plan is out of date.");
        expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      });
      rereadAfterWaterRejection.resolve();
      expect(requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      expect(root.querySelector("#batch-panel-technology table")).toBeNull();
      expect(root.querySelector(".ions")).toBeNull();
      expect(root.querySelector(".water-warning")).toBeNull();
      expect(input("mash_water_volume").value).toBe("18.5");
      expect(input("sparge_water_volume").value).toBe("0");
      expect(input("sparge_water_reserve_volume").value).toBe("3,5");
      expect(button("Save water preparation")).toHaveProperty("disabled", true);
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(previewsBeforeSave);
      await waitForUi(() => checkMineralization("refreshed"));
      expect(root.querySelector(".ions")?.closest("ha-expansion-panel")).toHaveProperty(
        "expanded",
        false,
      );
      expect(requests("brewery/batches/preview_draft_water_plan")).toHaveLength(
        previewsBeforeSave + 1,
      );
      await click("Save water preparation");
      const writes = requests("brewery/batches/set_water_volumes");
      expect(
        writes.slice(writesBeforeSave).map(([request]) => request.mineralization?.confirmation),
      ).toEqual([quotes[3.5].confirmation, freshQuote.confirmation]);
    }
    await waitForUi(() => expect(root.textContent).toContain("Water plan accepted"));
    checkMineralization("refreshed");
    expect(
      root.querySelector("#batch-panel-technology table")?.closest("ha-expansion-panel"),
    ).toHaveProperty("expanded", false);
    expect(root.querySelector(".water-volumes div:last-child dd")?.textContent).toBe("3.5 L");
  };

  await openPlanFromCatalog(root);
  await waitForUi(() => expect(input("sparge_water_volume")?.value).toBe(""));
  checkDateField();
  expect(input("mash_water_volume")).toBeNull();
  expect(input("sparge_water_reserve_volume")).toBeNull();
  enter("planned_at", "2026-12-09T14:00");
  await confirm();
  expect(callWS.mock.calls.some(([request]) => request.type === "brewery/batches/create")).toBe(
    false,
  );
  enter("sparge_water_volume", "0");
  const selector = (name: string) =>
    [...root.querySelectorAll<HTMLElement & { name: string; value: unknown }>("ha-selector")].find(
      (element) => element.name === name,
    );
  const chiller = () => selector("chiller_type");
  const prechiller = () => selector("use_prechiller");
  expect(chiller()).toBeUndefined();
  expect(prechiller()).toBeUndefined();
  await confirm();
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/create",
    recipe_id: "stout",
    expected_recipe_revision: 1,
    planned_at: "2026-12-09T14:00:00+02:00",
    mash_water_volume: 20,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2,
    grain_conditioning: 2,
    use_prechiller: false,
  });

  await waitForUi(() => expect(root.querySelector("time")).toBeTruthy());
  expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true");
  const time = root.querySelector("time")!;
  expect(time.dateTime).toBe("2026-12-09T12:00:42Z");
  expect(time.textContent).toContain("14:00");
  expect(time.textContent).not.toContain("14:00:42");
  expect(root.textContent).not.toContain("Europe/Riga");
  expect(
    [...root.querySelectorAll(".water-volumes div")].map((row) => [
      row.querySelector("dt")?.textContent?.trim(),
      row.querySelector("dd")?.textContent,
    ]),
  ).toEqual([
    ["Mash", "18.5 L"],
    ["Sparge", "0 L"],
    ["Reserve", "Unknown"],
  ]);

  await click("Add water preparation");
  expect(input("sparge_water_volume").value).toBe("0");
  expect(input("sparge_water_reserve_volume").value).toBe("");
  expect(button("Save water preparation")).toHaveProperty("disabled", true);
  await click("Discard changes");
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-09T12:00:42Z");

  await click("Add water preparation");
  enter("mash_water_volume", "18.5");
  enter("sparge_water_reserve_volume", "2,5");
  await nextTick();
  const savedEditor = input("mash_water_volume").closest("form");
  const callsBeforeTabs = callWS.mock.calls.length;
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(root.getElementById("batch-panel-technology")!.style.display).toBe("none");
  await click("Finish the technology settings");
  await nextTick();
  expect(root.activeElement).toBe(
    savedEditor?.closest("section")?.querySelector(".editor-heading h3"),
  );
  expect(input("mash_water_volume").closest("form")).toBe(savedEditor);
  expect(input("sparge_water_reserve_volume").value).toBe("2,5");
  expect(callWS.mock.calls).toHaveLength(callsBeforeTabs);
  await click("Cancel mineralization editing");
  await confirm();
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/set_water_volumes",
    batch_id: "batch-1",
    expected_revision: 1,
    expected_recipe_revision: 1,
    mash_water_volume: 18.5,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2.5,
  });

  await click("Reschedule");
  await click("Cancel");
  expect(root.querySelector("time")?.dateTime).toBe("2026-12-09T12:00:42Z");
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/batches/reschedule")).toEqual(
    [],
  );
  await click("Reschedule");
  checkDateField();
  expect(root.querySelectorAll("#batch-panel-overview form input")).toHaveLength(1);
  enter("planned_at", "2026-12-10T12:15");
  await confirm();
  const move = {
    type: "brewery/batches/reschedule",
    batch_id: "batch-1",
    expected_revision: 2,
    planned_at: "2026-12-10T12:15:00+02:00",
  };
  const moves = () =>
    callWS.mock.calls.map(([request]) => request).filter(({ type }) => type === move.type);
  await waitForUi(() =>
    expect(root.querySelector("form .confirm")).toHaveProperty("disabled", false),
  );
  expect(moves()).toEqual([move]);
  expect(input("planned_at").value).toBe("2026-12-10T12:15");
  await confirm();
  await waitForUi(() => expect(root.querySelector("time")?.dateTime).toBe(move.planned_at));
  expect(moves()).toEqual([move, { ...move, expected_revision: 3 }]);
  await calculateAndAccept("Edit water preparation", true);
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/batches/set_water_volumes",
    batch_id: "batch-1",
    expected_revision: 4,
    expected_recipe_revision: 1,
    mash_water_volume: 18.5,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 3.5,
    mineralization: {
      confirmation: freshQuote.confirmation,
      calculation: { preferred_forms: expect.arrayContaining([salt]) },
    },
  });

  expect(root.textContent).not.toContain("Freeze ice for the pre-chiller");
  const coolingWrites = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/patch_cooling");
  await click("Brewing");
  expect(chiller()?.value).toBe("unspecified");
  expect(prechiller()?.value).toBe(false);
  rejectCoolingRefresh = true;
  changeSelector(chiller()!, "none");
  const noChiller = {
    type: "brewery/batches/patch_cooling",
    batch_id: "batch-1",
    expected_revision: 5,
    changes: { chiller_type: "none" },
  };
  await waitForUi(() => expect(root.textContent).toContain("Save outcome is unknown"));
  expect(prechiller()?.closest<HTMLElement>("[data-form-field]")?.style.display).toBe("none");
  const coolingStatus = button("Check the plan")!.closest('[role="alert"]');
  expect(coolingStatus?.querySelectorAll("ha-button")).toHaveLength(1);
  expect(coolingStatus?.textContent).not.toContain("Cancel");
  expect(coolingWrites()).toEqual([noChiller]);
  root.getElementById("batch-tab-overview")!.click();
  await nextTick();
  expect(button("Start brew")).toHaveProperty("disabled", true);
  const retryRead = Promise.withResolvers<void>();
  coolingReadGate = retryRead.promise;
  await click("Check the plan");
  expect(button("Start brew")).toHaveProperty("disabled", true);
  expect(coolingWrites()).toEqual([noChiller]);
  retryRead.resolve();
  coolingReadGate = undefined;
  await waitForUi(() => expect(button("Check the plan")).toBeUndefined());
  expect(coolingWrites()).toEqual([noChiller]);
  expect(chiller()?.value).toBe("none");
  expect(root.textContent).toContain("Water plan accepted");

  changeSelector(chiller()!, "immersion");
  await waitForUi(() => expect(coolingWrites()).toHaveLength(2));
  expect(coolingWrites()[1]).toMatchObject({
    expected_revision: 6,
    changes: { chiller_type: "immersion" },
  });
  await waitForUi(() => expect(prechiller()?.value).toBe(false));

  externalCoolingChange = true;
  changeSelector(chiller()!, "counterflow");
  await waitForUi(() => expect(button("Check the plan")).toBeDefined());
  await click("Check the plan");
  await waitForUi(() => expect(button("Retry")).toBeDefined());
  await click("Check the plan");
  await waitForUi(() => expect(button("Check the plan")).toBeUndefined());
  expect(coolingWrites()).toHaveLength(3);
  expect(chiller()?.value).toBe("counterflow");
  await click("Cancel");
  expect(chiller()?.value).toBe("plate");

  await click("Edit water preparation");
  enter("sparge_water_reserve_volume", "4");
  changeSelector(prechiller()!, true);
  const iceTasks = () =>
    [...root.querySelectorAll(".tasks li")].filter((row) =>
      row.textContent?.includes("Freeze ice for the pre-chiller"),
    );
  await waitForUi(() => expect(iceTasks()).toHaveLength(1));
  expect(root.textContent).not.toContain("3–4 days");
  expect(coolingWrites()[3]).toMatchObject({
    expected_revision: 8,
    changes: { use_prechiller: true },
  });
  expect(input("sparge_water_reserve_volume").value).toBe("4");
  await click("Discard changes");
  expect(root.textContent).toContain("Water plan accepted");
  checkMineralization("refreshed");

  root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  await click("Start brew");
  expect(root.textContent).toContain("Choose instruments for the entire brew");
  type InstrumentList = HTMLElement & {
    value: string[];
    selector: {
      select: { mode: string; multiple: boolean; options: { value: string; label: string }[] };
    };
  };
  const groupPanels = () => [
    ...root.querySelectorAll<ExpansionPanel>(".instruments ha-expansion-panel"),
  ];
  const instrumentList = (name: string) =>
    root.querySelector<InstrumentList>(`.instruments ha-selector[name="${name}"]`)!;
  const counts = () => groupPanels().map(({ secondary }) => secondary);
  const expectInstrumentLabels = () => {
    expect(groupPanels().map(({ header }) => header)).toEqual([
      "Hydrometers",
      "Refractometers",
      "pH meters",
    ]);
    const hydrometers = instrumentList("hydrometer").selector.select;
    expect(hydrometers).toMatchObject({ mode: "list", multiple: true });
    expect(hydrometers.options.map(({ label }) => label)).toEqual([
      "Vinoferm 013.007.0",
      "Stevenson Reeves S1500",
    ]);
    expect(
      instrumentList("refractometer").selector.select.options.map(({ label }) => label),
    ).toEqual(["RHB-32 ATC"]);
    expect(instrumentList("instruments").selector.select.options.map(({ label }) => label)).toEqual(
      ["New instrument profile"],
    );
  };
  const choose = async (group: string, value: string[]) => {
    instrumentList(group).dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    await nextTick();
  };
  const toggleGroup = async (index: number) => {
    const panel = groupPanels()[index];
    panel.shadowRoot!.querySelector("button")!.click();
    panel.dispatchEvent(
      new CustomEvent("expanded-changed", { detail: { expanded: panel.expanded } }),
    );
    await nextTick();
  };
  await waitForUi(expectInstrumentLabels);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, false, false]);
  expect(counts()).toEqual(["0 of 2", "0 of 1", "0 of 1"]);
  await toggleGroup(0);
  await toggleGroup(1);
  await toggleGroup(2);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([true, true, true]);
  await choose("hydrometer", ["hydrometer_sg_20c", "stevenson_reeves_s1500", "hydrometer_sg_20c"]);
  expect(counts()).toEqual(["2 of 2", "0 of 1", "0 of 1"]);
  await choose("refractometer", ["refractometer_brix_atc_32", "hydrometer_sg_20c"]);
  await choose("ph_meter", ["ph818"]);
  await choose("instruments", ["new_profile"]);
  await toggleGroup(0);
  expect(counts()).toEqual(["2 of 2", "1 of 1", "1 of 1"]);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  await toggleGroup(0);
  expect(instrumentList("hydrometer").value).toEqual([
    "hydrometer_sg_20c",
    "stevenson_reeves_s1500",
  ]);
  await choose("hydrometer", ["stevenson_reeves_s1500"]);
  expect(counts()).toEqual(["1 of 2", "1 of 1", "1 of 1"]);
  expect(instrumentList("refractometer").value).toEqual(["refractometer_brix_atc_32"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  await choose("refractometer", []);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  await toggleGroup(0);
  const groupBeforeReconnect = groupPanels()[0];
  const readsBeforeReconnect = callWS.mock.calls.filter(
    ([r]) => r.type === "brewery/batches/get",
  ).length;
  socket.connected = false;
  socket.dispatchEvent(new Event("disconnected"));
  await nextTick();
  expect(startForm()?.querySelector(".confirm")).toHaveProperty("disabled", true);
  socket.connected = true;
  socket.dispatchEvent(new Event("ready"));
  await waitForUi(() =>
    expect(startForm()?.querySelector(".confirm")).toHaveProperty("disabled", false),
  );
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(
    readsBeforeReconnect + 1,
  );
  expect(groupPanels()[0]).toBe(groupBeforeReconnect);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  const readsBeforeReplacement = callWS.mock.calls.filter(
    ([r]) => r.type === "brewery/batches/get",
  ).length;
  card.remove();
  onTestFinished(() => {
    card.hass = { ...card.hass, user: { id: "disposed-start-card", is_admin: false } };
  });
  let mountedStartCard = mountStartCatalog();
  root = mountedStartCard.shadowRoot!;
  await waitForUi(() =>
    expect(startForm()?.querySelector(".confirm")).toHaveProperty("disabled", false),
  );
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/get")).toHaveLength(
    readsBeforeReplacement + 1,
  );
  expect(root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe("true");
  expect(root.querySelector("#batch-panel-technology form .confirm")).toBeTruthy();
  expect(groupPanels()[0]).toBe(groupBeforeReconnect);
  expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, true, true]);
  expect(counts()).toEqual(["1 of 2", "0 of 1", "1 of 1"]);
  expect(instrumentList("ph_meter").value).toEqual(["ph818"]);
  expect(instrumentList("instruments").value).toEqual(["new_profile"]);
  const startReads = () =>
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/get").length;
  const assertCleanSelection = () => {
    expect(counts()).toEqual(["0 of 2", "0 of 1", "0 of 1"]);
    expect(groupPanels().map(({ expanded }) => expanded)).toEqual([false, false, false]);
    expect(instrumentList("ph_meter").value).toEqual([]);
  };
  const rereadStart = async () => {
    const before = callWS.mock.calls.length;
    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(button("Retry")).toBeUndefined());
    const requests = callWS.mock.calls.slice(before).map(([request]) => request.type);
    expect(requests.filter((type) => type === "brewery/batches/get")).toHaveLength(1);
    expect(
      requests.filter((type) => type === "brewery/batches/preview_grain").length,
    ).toBeLessThanOrEqual(1);
    expect(
      requests.every(
        (type) => type === "brewery/batches/get" || type === "brewery/batches/preview_grain",
      ),
    ).toBe(true);
  };
  startAvailable = false;
  await rereadStart();
  expect(groupPanels()).toHaveLength(0);
  startAvailable = true;
  await rereadStart();
  expect(groupPanels()).toHaveLength(0);
  await click("Start brew");
  assertCleanSelection();
  await choose("ph_meter", ["ph818"]);

  const replaceStartCard = async (isAdmin: boolean) => {
    const before = startReads();
    const previous = mountedStartCard;
    previous.remove();
    onTestFinished(() => {
      previous.hass = { ...startHass(false), user: { id: "disposed-start-card", is_admin: false } };
    });
    mountedStartCard = mountStartCatalog(isAdmin);
    root = mountedStartCard.shadowRoot!;
    await waitForUi(() => expect(root.querySelector("#batch-tab-overview")).toBeTruthy());
    expect(startReads()).toBe(before + 1);
    expect(groupPanels()).toHaveLength(0);
  };
  startAvailable = false;
  await replaceStartCard(false);
  startAvailable = true;
  mountedStartCard.hass = startHass(true);
  await nextTick();
  await replaceStartCard(true);
  await click("Start brew");
  assertCleanSelection();
  await choose("ph_meter", ["ph818"]);
  await click("Cancel", startForm()!);
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/batches/start"),
  ).toHaveLength(0);
  await click("Start brew");
  assertCleanSelection();
  await confirm();
  expect(callWS).toHaveBeenCalledWith(
    expect.objectContaining({ type: "brewery/batches/start", instruments: [] }),
  );
  await waitForUi(() => expect(root.textContent).toContain("The batch or recipe changed."));
  const confirmStart = startForm()?.querySelector(".confirm");
  expect(confirmStart).toHaveProperty("disabled", true);
  expect(
    startForm()?.querySelector('[data-code="ui.planning.status.outdated"]')?.textContent,
  ).toContain("The water plan is out of date.");
  await click("Cancel", startForm()!);
  const expectStaleStart = () => {
    const reasons = root.querySelector(".start-reasons");
    expect(
      reasons?.querySelector('[data-code="ui.planning.status.outdated"]')?.textContent,
    ).toContain("The water plan is out of date.");
    expect(reasons?.nextElementSibling).toBe(button("Start brew")?.closest(".batch-actions"));
    expect(button("Start brew")).toHaveProperty("disabled", true);
    expect(button("Edit water preparation")).toBeDefined();
    expect(button("Add water preparation")).toBeUndefined();
  };
  expectStaleStart();
  expect(root.textContent).not.toContain("Brew started");

  root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const batchRow = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await waitForUi(() => expect(batchRow()).toBeTruthy());
  batchRow()!.click();
  await waitForUi(expectStaleStart);
  await calculateAndAccept("Edit water preparation");
  expect(root.querySelector(".start-reasons")).toBeNull();
  expect(button("Start brew")).toHaveProperty("disabled", false);
  await click("Start brew");
  await waitForUi(expectInstrumentLabels);
  await choose("hydrometer", ["hydrometer_sg_20c"]);
  await choose("refractometer", ["refractometer_brix_atc_32"]);
  await choose("hydrometer", ["hydrometer_sg_20c", "stevenson_reeves_s1500"]);
  await choose("ph_meter", ["ph818"]);
  await choose("instruments", ["new_profile"]);
  await confirm();
  const starts = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/batches/start");
  const expectedStart = {
    type: "brewery/batches/start",
    batch_id: "batch-1",
    expected_revision: 10,
    expected_recipe_revision: 2,
    instruments: [
      "hydrometer_sg_20c",
      "refractometer_brix_atc_32",
      "stevenson_reeves_s1500",
      "ph818",
      "new_profile",
    ],
  };
  await waitForUi(() => expect(button("Retry")).toBeDefined());
  expect(starts()).toHaveLength(2);
  expect(starts().at(-1)).toEqual(expectedStart);
  expect(button("Start brew")).toHaveProperty("disabled", true);
  await confirm();
  expect(starts()).toHaveLength(2);

  await click("Retry");
  await waitForUi(() => expect(button("Start brew")).toHaveProperty("disabled", false));
  expect(starts()).toHaveLength(2);
  await confirm();
  await waitForUi(() => expect(root.textContent).toContain("Open log"));
  expect(root.querySelector("h3")?.textContent).toBe("Preparation");
  expect(starts()).toHaveLength(3);
  expect(starts().at(-1)).toEqual({
    ...expectedStart,
    expected_revision: 11,
    expected_recipe_revision: 3,
  });
});

it.each([
  ["volumes_required", false, false, ["Enter all three water volumes"]],
  ["manual", true, false, ["Confirm the water volumes against the current recipe before starting"]],
  ["manual", false, true, []],
  ["manual", false, false, []],
  ["accepted", false, false, []],
  ["outdated", false, false, []],
  ["required", false, false, ["Water mineralization has not been saved"]],
  [
    "volumes_required",
    true,
    true,
    [
      "Confirm the water volumes against the current recipe before starting",
      "Enter all three water volumes",
    ],
  ],
] as const)(
  "shows server start reasons for %s / scale %s / grain %s",
  async (status, scale, grain, reasons) => {
    const planned_at = "2026-12-09T12:00:00Z";
    const savedPlan = status === "accepted" || status === "outdated";
    const waterVolume = {
      volume: { value: 20, unit: "l" },
      temperature: { value: 20, unit: "C" },
    };
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      switch (type) {
        case "brewery/recipes/list":
          return [];
        case "brewery/batches/list":
          return [
            {
              batch_id: "batch-1",
              recipe_id: "stout",
              recipe_name: "Dry stout",
              planned_at,
              status: "planned",
              revision: 1,
            },
          ];
        case "brewery/batches/get":
          return {
            batch: {
              id: "batch-1",
              brew: { recipe_id: "stout", planned_at },
              clarifications: { milling_selection_outdated: grain },
              water_plan: {
                mash_water_volume: waterVolume,
                sparge_water_volume: waterVolume,
                ...(status === "volumes_required"
                  ? {}
                  : { sparge_water_reserve_volume: waterVolume }),
                ...(savedPlan ? { salt_additions: {} } : {}),
              },
            },
            revision: 1,
            recipe_revision: 1,
            water_targets: status === "required" ? { calcium: 50 } : {},
            water_plan_status: status,
            scaling_outdated: scale,
            start_form: { data: {}, schema: [] },
            edit_form: {
              schema: [],
              data: {
                mash_water_volume: 20,
                sparge_water_volume: 20,
                ...(status === "volumes_required" ? {} : { sparge_water_reserve_volume: 20 }),
              },
            },
          };
        default:
          throw new Error(type);
      }
    });
    const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
    await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    const { action } = waterEditor(root);
    await waitForUi(() => expect(action("Start brew")?.disabled).toBe(reasons.length > 0));
    expect(
      root
        .querySelector(
          '#batch-panel-technology [data-code="batch.messages.milling_selection_outdated"]',
        )
        ?.textContent?.includes("Milling selection was reset after the recipe changed") ?? false,
    ).toBe(grain);

    expect(
      [...root.querySelectorAll(".start-reasons [data-code] > span[aria-hidden]")].map((row) =>
        row.textContent?.trim(),
      ),
    ).toEqual(reasons);
    expect(
      action(
        status !== "volumes_required" || savedPlan
          ? "Edit water preparation"
          : "Add water preparation",
      ),
    ).toBeDefined();
    expect(
      action(
        status !== "volumes_required" || savedPlan
          ? "Add water preparation"
          : "Edit water preparation",
      ),
    ).toBeUndefined();
  },
);

it("waits for the latest grain preview across tabs and serializes grain writes", async () => {
  const planned = {
    batch_id: "grain-batch",
    recipe_id: "stout",
    recipe_name: "Dry stout",
    planned_at: "2026-12-19T12:00:00Z",
    status: "planned",
    revision: 1,
  };
  const previews: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const firstWrite = Promise.withResolvers<void>();
  let indices: number[] | undefined;
  let percentage: number | undefined = 2;
  let revision = 1;
  let started = false;
  const callWS = vi.fn(
    async (request: {
      type: string;
      milling_indices?: number[];
      changes?: { milling_indices?: number[]; grain_conditioning?: number | null };
    }) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(stout)];
        case "brewery/batches/list":
          return [planned];
        case "brewery/batches/get":
          return {
            batch: {
              id: planned.batch_id,
              brew: { recipe_id: planned.recipe_id, planned_at: planned.planned_at },
              clarifications: {
                milling_indices: indices,
                grain_conditioning:
                  percentage === undefined ? undefined : { value: percentage, unit: "%" },
              },
            },
            revision,
            recipe_revision: 1,
            water_plan_status: "accepted",
            edit_form: { schema: [], data: {} },
            start_form: { schema: [], data: {} },
          };
        case "brewery/batches/preview_grain": {
          if (request.milling_indices !== undefined) {
            const preview = Promise.withResolvers<void>();
            previews.push(preview);
            await preview.promise;
          }
          const selected = request.milling_indices ?? [0, 1];
          return {
            options: ["Vienna", "Pale ale"].map((name, index) => ({
              index,
              name,
              mass: { value: 4, unit: "kg" },
            })),
            grain: {
              has_grain: true,
              requires_milling: selected.length > 0,
              total_mass: { value: 8.35, unit: "kg" },
              milling_mass: { value: selected.length * 4, unit: "kg" },
            },
          };
        }
        case "brewery/batches/patch_grain":
          if (revision === 1) await firstWrite.promise;
          indices = request.changes?.milling_indices ?? indices;
          if (request.changes && "grain_conditioning" in request.changes)
            percentage = request.changes.grain_conditioning ?? undefined;
          return { batch: { id: planned.batch_id }, revision: ++revision };
        case "brewery/batches/start":
          started = true;
          return { batch: { id: planned.batch_id, brew: { recipe: stout } }, revision: ++revision };
        case "brewery/brews/get":
          return brewSnapshot({ stage: "preparation" });
        default:
          throw new Error(request.type);
      }
    },
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const { action } = waterEditor(root);
  const tab = (name: string) => root.getElementById(`batch-tab-${name}`)!;
  const choices = () => [...root.querySelectorAll<HaCheckbox>("fieldset ha-checkbox")];
  const writes = () =>
    callWS.mock.calls.map(([r]) => r).filter((r) => r.type === "brewery/batches/patch_grain");
  await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  await waitForUi(() => expect(choices()).toHaveLength(2));
  tab("technology").click();
  expect(writes()).toHaveLength(0);
  const mass = () => root.querySelector(".grain-summary dd")!;
  expect(mass().textContent).toContain("8 of 8 kg");
  const moisture = root.querySelector<HTMLInputElement>(".conditioning input")!;
  moisture.value = "101";
  moisture.dispatchEvent(new Event("input"));
  await nextTick();
  moisture.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  await nextTick();
  expect(mass().classList.contains("outdated")).toBe(false);
  expect(root.querySelector(".conditioning [role=alert]")?.textContent).toContain("100 %");
  expect(writes()).toHaveLength(0);
  action("Cancel").click();
  await nextTick();
  await waitForUi(() => expect(choices()).toHaveLength(2));
  choices()[0].click();
  choices()[1].click();
  await waitForUi(() => expect(previews).toHaveLength(2));
  expect(mass().classList.contains("outdated")).toBe(true);
  expect(mass().closest("section")?.textContent).not.toContain("Cancel");
  tab("overview").click();
  await nextTick();
  expect(action("Start brew").disabled).toBe(true);
  previews[0].resolve();
  await nextTick();
  expect(writes()).toHaveLength(0);
  vi.useFakeTimers();
  try {
    previews[1].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes()).toHaveLength(1);
    const saving = () => mass().closest("section")?.querySelector("h3 [role=status]");
    await vi.advanceTimersByTimeAsync(499);
    expect(saving()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(saving()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
  expect(writes()[0]).toMatchObject({
    expected_recipe_revision: 1,
    expected_revision: 1,
    changes: { milling_indices: [] },
  });
  expect(action("Start brew").disabled).toBe(true);

  tab("technology").click();
  const field = root.querySelector<HTMLInputElement>(".conditioning input")!;
  expect(field.disabled).toBe(false);
  field.value = "0";
  field.dispatchEvent(new Event("input"));
  expect(previews).toHaveLength(2);
  field.dispatchEvent(
    new FocusEvent("focusout", { bubbles: true, relatedTarget: tab("overview") }),
  );
  tab("overview").click();
  await waitForUi(() => expect(previews).toHaveLength(3));
  previews[2].resolve();
  await nextTick();
  expect(writes()).toHaveLength(1);
  firstWrite.resolve();
  await waitForUi(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]).toMatchObject({
    expected_recipe_revision: 1,
    expected_revision: 2,
    changes: { grain_conditioning: 0 },
  });
  await waitForUi(() => expect(action("Start brew").disabled).toBe(false));
  action("Start brew").click();
  await waitForUi(() => expect(root.querySelector("form .confirm")).toBeTruthy());
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await waitForUi(() => expect(started).toBe(true));
  expect(writes()).toHaveLength(2);
  expect(indices).toEqual([]);
  expect(percentage).toBe(0);
});

it("keeps the Technology hop summary aligned with each saved batch revision", async () => {
  const planned_at = "2026-12-19T20:17:42Z";
  const id = "hop-forecast-summary";
  const batchIds = [
    id,
    "accepted-at-start",
    "accepted-without-bounds",
    "zero-bitterness",
    "manual-edge",
  ];
  const firstReads = new Map([
    [1, 0],
    [6, 1],
    [9, 2],
    [11, 3],
    [12, 4],
  ]);

  const boil = { use: "add_to_boil", time: { value: 60, unit: "min" }, step: 1 };
  const alpha_acid = { value: 6, unit: "%" };
  const magnum = { name: "Magnum", amount: { value: 20, unit: "g" }, alpha_acid, timing: boil };
  const aroma = {
    ...magnum,
    name: "Golding",
    amount: { value: 15, unit: "g" },
    timing: {
      ...boil,
      step: 2,
      time: { value: 10, unit: "min" },
      duration: { value: 15, unit: "min" },
    },
  };
  const extract = { ...aroma, name: "Extract", amount: { value: 2, unit: "ml" } };
  const original = [magnum, aroma];
  const batch_size = { unit: "l", value: 25 };
  const original_gravity = { unit: "sg", value: 1.055 };
  const boil_time = { unit: "min", value: 80 };
  const pre_boil_size = { unit: "l", value: 31 };
  const boil_steps = [60, 10, 3, 7].map((minutes, index) => ({
    name: `Boil step ${index + 1}`,
    ramp_time: { unit: "sec", value: 0 },
    step_time: { unit: "min", value: minutes },
  }));
  const cooling = { chiller_type: "plate" };
  const recipe = (hops: typeof original) => ({
    ...stout.recipe,
    beerjson: {
      ...stout.recipe.beerjson,
      type: "all grain",
      batch_size,
      original_gravity,
      boil: { boil_time, pre_boil_size, boil_steps },
      ibu_estimate: { method: "Tinseth", value: { unit: "IBUs", value: 30 } },
      ingredients: {
        fermentable_additions: stout.recipe.beerjson.ingredients.fermentable_additions.map(
          (grain) => ({ ...grain, type: "grain" }),
        ),
        hop_additions: hops,
      },
    },
  });
  const planned = { id, clarifications: cooling, brew: { planned_at, recipe_id: stout.recipe.id } };
  const started = {
    id,
    clarifications: cooling,
    brew: { planned_at, started_at: planned_at, recipe: recipe(original), journal: [] },
  };
  const firstPack = "e2f765c2-8732-44c8-be52-70738d619bb1";
  const secondPack = "4ea490ce-d719-4965-960c-4c811d8fbb03";
  const pack = (
    id: string,
    declared_aa_pct: number,
    evaluated_on: string,
    factor: number,
    remaining_aa: number,
  ) => ({
    passport: {
      id,
      facts: {
        name: "Golding",
        declared_aa_pct,
        observed_on: "2026-11-15",
        industrial_packed: { value: "2026-10", precision: "month", source: "reported" },
        purchased: { value: "2026-11-15", precision: "day", source: "reported" },
      },
    },
    evaluated_on,
    aging_version: "garetz-1",
    aging: {
      start: "2026-10-15",
      retail: null,
      purchase: "2026-11-15",
      reported_intervals: [{ fact: "industrial_packed", first: "2026-10-01", last: "2026-10-31" }],
      start_source: "industrial_date",
      calendar_hemisphere: null,
      period_days: [31, 0, evaluated_on === "2026-12-01" ? 16 : 17],
      factor,
      remaining_aa,
      ba: {
        base: 0.045,
        alternatives: [0.035, 0.055],
        from_catalog: true,
        reference_conditions_unconfirmed: false,
      },
      loss: {
        base: 0.3,
        alternatives: [],
        from_catalog: true,
        reference_conditions_unconfirmed: false,
      },
      exposures: [
        {
          days: evaluated_on === "2026-12-01" ? 112.61188911396366 : 53.17136272310289,
          retail_c: null,
        },
      ],
    },
  });
  const packages = {
    [firstPack]: pack(firstPack, 5.5, "2026-12-01", 0.8, 0.044),
    [secondPack]: pack(secondPack, 7, "2026-12-02", 0.9, 0.063),
  };
  const additions = [
    {
      recipe_addition_index: 0,
      variety: "Golding",
      grams: 31.5,
      package_id: firstPack,
      in_correction_group: true,
    },
    {
      recipe_addition_index: 1,
      variety: "Golding",
      grams: 15,
      package_id: secondPack,
      in_correction_group: false,
    },
  ];
  const basis = {
    recipe_id: stout.recipe.id,
    additions: original,
    scale: 1,
    conditions: { batch_size, original_gravity, boil_time, pre_boil_size, ...cooling },
    version: "1",
  };
  const manual = { basis, packages, additions, unavailable_reason: "manual_plan" };
  type AcceptedRange = {
    lower_ibu?: number;
    upper_ibu?: number;
    coverage: string;
    reason?: string;
  };
  const range: AcceptedRange = { lower_ibu: 20, upper_ibu: 30, coverage: "3/9", reason: "budget" };
  const unavailable = { coverage: "0/9", reason: "budget" };
  const point = { lower_ibu: 0, upper_ibu: 0, coverage: "1/1" };
  const forecast: {
    baseline_ibu: number;
    range: AcceptedRange;
    model_version: string;
    input_basis: string;
  } = {
    baseline_ibu: 25,
    range,
    model_version: "smph-1",
    input_basis: "a".repeat(64),
  };
  const plan = {
    basis,
    packages,
    additions,
    target_ibu: 28,
    forecast,
    author_ibu: recipe(original).beerjson.ibu_estimate,
  };
  const before = { ...started, hop_plan_at_start: "plan", hop_plan: plan };
  const adjusted = {
    ...before,
    hop_correction: {
      proposal_id: "corrected",
      grams: { "0": 35 },
      calculated_at: planned_at,
      basis: {},
      forecast: { baseline_ibu: 25.1, model_version: "smph-1", input_basis: "b".repeat(64) },
    },
  };
  const labelAA = (snapshot: ReturnType<typeof pack>) => ({
    unit: "%",
    value: snapshot.passport.facts.declared_aa_pct,
  });
  const effective = (grams: number) =>
    recipe([
      {
        ...magnum,
        name: "Golding",
        amount: { value: grams, unit: "g" },
        alpha_acid: labelAA(packages[firstPack]),
      },
      { ...aroma, alpha_acid: labelAA(packages[secondPack]) },
    ]);
  const editorFields = <Dose>(hops: typeof original, doses: Dose[]) => ({
    edit_form: { schema: [], data: {} },
    hop_editor_rows: hops.map((hop, index) => ({
      original: hop,
      dose: doses[index],
      correctable: hop.amount.unit === "g",
    })),
  });
  const draftFields = editorFields(original, additions);
  const recipeDoses = original.map((hop, index) => ({
    recipe_addition_index: index,
    variety: hop.name,
    grams: hop.amount.value,
    in_correction_group: index === 0,
  }));
  const currentRecipe = recipe([
    magnum,
    { ...aroma, timing: { ...aroma.timing, step: 4, time: { value: 7, unit: "min" } } },
  ]);
  const acceptedReplies = [
    { batch: planned, effective_recipe: recipe(original), ...editorFields(original, recipeDoses) },
    { batch: { ...planned, hop_plan: manual }, effective_recipe: effective(31.5), ...draftFields },
    {
      batch: { ...planned, hop_plan: plan },
      effective_recipe: effective(31.5),
      effective_hop_ibu: 25,
      effective_hop_range: range,
      ...draftFields,
    },
    {
      batch: { ...planned, hop_plan: plan },
      hop_plan_outdated: true,
      effective_recipe: currentRecipe,
      ...editorFields(currentRecipe.beerjson.ingredients.hop_additions, additions),
    },
    {
      batch: {
        ...started,
        brew: { ...started.brew, recipe: currentRecipe },
        hop_plan_at_start: "recipe",
        hop_plan: plan,
      },
      effective_recipe: currentRecipe,
    },
    {
      batch: before,
      effective_recipe: effective(31.5),
      effective_hop_ibu: 25,
      effective_hop_range: range,
    },
    { batch: adjusted, effective_recipe: effective(35), effective_hop_ibu: 25.1 },
    {
      batch: before,
      effective_recipe: effective(31.5),
      effective_hop_ibu: 25,
      effective_hop_range: range,
    },
  ];
  const noBounds = { ...plan, forecast: { ...forecast, range: unavailable } };
  const noBoundsStart = { ...before, hop_plan: noBounds };
  // Zero doses and OG 1 give no hop or malt bitterness. Keep the known
  // chemistry and timed boil so the zero receipt still has a valid basis.
  const zeroGravity = { unit: "sg", value: 1 };
  const zeroHops = original.map((hop) => ({ ...hop, amount: { unit: "g", value: 0 } }));
  const zeroRecipe = recipe(zeroHops);
  zeroRecipe.beerjson.original_gravity = zeroGravity;
  zeroRecipe.beerjson.ibu_estimate.value.value = 0;
  const zeroEffective = {
    ...zeroRecipe,
    beerjson: {
      ...zeroRecipe.beerjson,
      ingredients: {
        ...zeroRecipe.beerjson.ingredients,
        hop_additions: effective(0).beerjson.ingredients.hop_additions.map((hop) => ({
          ...hop,
          amount: { unit: "g", value: 0 },
        })),
      },
    },
  };
  const edgeOriginal = [...original, extract];
  const zeroPack = pack(firstPack, 0, "2026-12-01", 0, 0);
  const unknownPack = {
    passport: { id: secondPack, facts: { name: "Golding", observed_on: "2026-11-15" } },
    evaluated_on: "2026-12-02",
    aging_version: "garetz-1",
    unavailable_reason: "missing_start",
  };
  const edgePlan = {
    ...manual,
    basis: { ...basis, additions: edgeOriginal },
    packages: { [firstPack]: zeroPack, [secondPack]: unknownPack },
    additions: [
      ...additions,
      {
        recipe_addition_index: 2,
        variety: "Extract",
        unsupported_amount: extract.amount,
        in_correction_group: false,
      },
    ],
  };
  const edgeRecipe = recipe([
    {
      ...magnum,
      name: "Golding",
      amount: { value: 31.5, unit: "g" },
      alpha_acid: labelAA(zeroPack),
    },
    aroma,
    extract,
  ]);
  function collisionReply(differentPurchase: boolean, reference: boolean, closeAlpha = false) {
    const first = pack(firstPack, 5.01, "2026-12-01", 0.8, 0.0441);
    const second = pack(secondPack, closeAlpha ? 5.04 : 5.01, "2026-12-01", 0.8, 0.0444);
    if (differentPurchase) second.passport.facts.purchased.value = "2026-10-15";
    const hop = { ...magnum, name: "Golding", alpha_acid: labelAA(first) };
    const hops = [hop, { ...hop, alpha_acid: labelAA(second) }, hop];
    const pinned = {
      ...plan,
      forecast: { ...forecast, baseline_ibu: 24.94 },
      basis: { ...basis, additions: hops },
      packages: { [firstPack]: first, [secondPack]: second },
      additions: [...additions, { ...additions[0], recipe_addition_index: 2 }],
    };
    return {
      batch: { ...planned, hop_plan: pinned },
      effective_recipe: recipe(hops),
      hop_plan_outdated: reference,
      effective_hop_ibu: reference ? undefined : 24.94,
    };
  }
  const replies = [
    ...acceptedReplies,
    {
      batch: { ...adjusted, hop_plan: noBounds },
      effective_recipe: effective(35),
      effective_hop_ibu: 25.1,
    },
    {
      batch: noBoundsStart,
      effective_recipe: effective(31.5),
      effective_hop_ibu: 25,
      effective_hop_range: unavailable,
    },
    {
      batch: {
        ...before,
        brew: { ...before.brew, recipe: zeroRecipe },
        hop_plan: {
          ...plan,
          author_ibu: zeroRecipe.beerjson.ibu_estimate,
          basis: {
            ...basis,
            additions: zeroHops,
            conditions: { ...basis.conditions, original_gravity: zeroGravity },
          },
          additions: additions.map((dose) => ({ ...dose, grams: 0, in_correction_group: false })),
          target_ibu: 0,
          forecast: { ...forecast, baseline_ibu: 0, range: point },
        },
      },
      effective_recipe: zeroEffective,
      effective_hop_ibu: 0,
      effective_hop_range: point,
    },
    {
      batch: { ...planned, hop_plan: edgePlan },
      effective_recipe: edgeRecipe,
      ...editorFields(edgeOriginal, edgePlan.additions),
    },
    collisionReply(false, false, true),
    collisionReply(true, false),
    collisionReply(true, true),
    collisionReply(false, false),
    collisionReply(false, true),
    collisionReply(false, false),
    collisionReply(false, true),
  ];
  const catalog = new Map(
    Object.entries(packages).map(([id, snapshot]) => [id, snapshot.passport]),
  );
  let revision = 0;
  let selectedBatch = id;
  const callWS = vi.fn(async ({ type, batch_id }: { type: string; batch_id?: string }) => {
    if (type === "brewery/batches/get") {
      const reply = replies[revision++];
      const start = [...firstReads].findLast(([read]) => read <= revision)!;
      expect(batch_id).toBe(batchIds[start[1]]);
      return {
        ...reply,
        batch: { ...reply.batch, id: batch_id },
        revision,
        recipe_revision: 1,
        recipe_name: "Dry stout",
      };
    }
    if (type === "brewery/batches/list")
      return [
        {
          batch_id: selectedBatch,
          recipe_id: stout.recipe.id,
          recipe_name: "Dry stout",
          planned_at,
          status: "planned",
          revision: 1,
        },
      ];
    if (type === "brewery/batches/preview_grain") return noGrainPreview;
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/hop_packages/list") return [...catalog.values()];
    throw new Error(type);
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  let card: ReturnType<typeof createBreweryCard>;
  let root: ShadowRoot;
  const context = {
    language: "en",
    connection,
    callWS: callWS as HomeAssistant["callWS"],
    user: { id: "brewer", is_admin: false },
    config: { time_zone: "UTC" },
  };
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const summary = () => root.querySelector<HTMLElement>("#batch-panel-technology .hop-summary")!;
  const list = (selector: string) =>
    [...summary().querySelectorAll(selector)].map((item) =>
      item.textContent?.replace(/\s+/g, " ").trim(),
    );
  const pencil = () => root.querySelector('#batch-panel-technology [label="Edit hop plan"]');
  const mainRange = () => summary().querySelector(":scope > .range-result");
  const activeBitterness = () => list(".summary-bitterness strong");
  async function openBatch(batchIndex: number) {
    card?.remove();
    selectedBatch = batchIds[batchIndex];
    card = createBreweryCard();
    card.setConfig({ navigation_history: false });
    card.layout = undefined;
    card.preview = false;
    card.hass =
      batchIndex === 0 ? context : { ...context, locale: { number_format: "decimal_comma" } };
    document.body.append(card);
    root = card.shadowRoot!;
    await waitForUi(() => expect(row()).toBeTruthy());
    row()!.click();
    await waitForUi(() => expect(summary()).toBeTruthy());
    root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
    await nextTick();
  }
  await openBatch(0);
  const summaryCalls = () =>
    callWS.mock.calls
      .map(([{ type }]) => type)
      .filter((type) => type !== "brewery/batches/preview_grain");
  const initialCalls = summaryCalls();
  expect(initialCalls.filter((type) => type === "brewery/batches/get")).toHaveLength(1);
  async function refresh(next: number, verify: () => void) {
    const start = summaryCalls().length;
    const batchIndex = firstReads.get(next);
    if (batchIndex === undefined) {
      connection.dispatchEvent(new Event("disconnected"));
      connection.dispatchEvent(new Event("ready"));
    } else await openBatch(batchIndex);
    await waitForUi(() => {
      expect(revision).toBe(next);
      verify();
    });
    const requests = summaryCalls().slice(start);
    expect(
      batchIndex === undefined
        ? requests
        : requests.filter((type) => type === "brewery/batches/get"),
    ).toEqual(["brewery/batches/get"]);
  }
  expect(list(":scope > p")).toEqual(["Per recipe"]);
  expect(list(".summary-group h4 span:last-child")).toEqual(["20 g", "15 g"]);
  expect(list(".summary-line > div:last-child > strong")).toEqual(["20 g", "15 g"]);
  expect(mainRange()).toBeNull();
  expect(pencil()).toBeTruthy();

  const knownAA = (decimalComma: boolean) =>
    decimalComma ? ["AA 5,5 → 4,4%", "AA 7 → 6,3%"] : ["AA 5.5 → 4.4%", "AA 7 → 6.3%"];
  await refresh(2, () => {
    expect(list(":scope > p")).toEqual(["Manual plan · no IBU forecast"]);
    expect(list(".summary-line > div:first-child > strong")).toEqual(["Golding", "Golding"]);
    expect(list(".summary-line > div:first-child > small")).toEqual([
      "60 min before the end",
      knownAA(false)[0],
      "10 min before the end · Duration: 15 min",
      knownAA(false)[1],
    ]);
    expect(list(".summary-group h4 span:last-child")).toEqual(["31.5 g", "15 g"]);
    expect(list(".summary-line > div:last-child > small")).toEqual(["Per recipe: Magnum · 20 g"]);
    expect(mainRange()).toBeNull();
    expect(list("ha-expansion-panel > p").join("\n")).toMatch(
      /12\/01\/2026.*F 0\.8.*10\/15\/2026[\s\S]*12\/02\/2026.*F 0\.9/,
    );
  });
  await refresh(3, () => {
    expect(activeBitterness()).toEqual(["25 IBU", "28 IBU"]);
    expect(summary().textContent).toContain("Recipe target (SMPH)");
    expect(summary().textContent).not.toContain("30 IBU");
    expect(mainRange()?.textContent).toContain("Checked 3 of 9 scenarios");
    expect(list(".mark").length).toBe(2);
    expect(summary().querySelector<HTMLElement>(".mark.forecast")?.style.insetInlineStart).toBe(
      "50%",
    );
    expect(summary().querySelector<HTMLElement>(".mark.target")?.style.insetInlineStart).toBe(
      "80%",
    );
  });
  const beforeLocale = callWS.mock.calls.length;
  card!.hass = { ...context, locale: { number_format: "decimal_comma" } };
  await nextTick();
  expect(list(".summary-line > div:last-child > strong")).toEqual(["31,5 g", "15 g"]);
  expect(list("ha-expansion-panel > p").join("\n")).toContain("12/01/2026");
  expect(callWS.mock.calls.length).toBe(beforeLocale);

  for (const [next, status] of [
    [4, "Plan is outdated"],
    [5, "Previous plan for reference"],
  ] as const) {
    await refresh(next, () => {
      expect(list(":scope > p")).toEqual(["Per recipe", status]);
      expect(activeBitterness()).toEqual([]);
      expect(mainRange()).toBeNull();
      expect(list(".summary-line > div:last-child > strong")).toEqual(["20 g", "15 g"]);
      expect(summary().querySelector(".summary-group")?.textContent).not.toContain("AA");
      const [early, late] = list(".reference-addition");
      expect(early).toMatch(
        /Golding.*Boil.*Step 1.*60 min before step end.*31,5 g.*AA 5,5 → 4,4%.*12\/01\/2026.*F 0,8/s,
      );
      expect(late).toMatch(
        /Golding.*Boil.*Step 2.*10 min before step end.*Duration: 15 min.*15 g.*AA 7 → 6,3%.*12\/02\/2026/s,
      );
      expect(list(".reference-addition")).toHaveLength(2);
      expect(list(".reference-addition").join("")).not.toMatch(/Step 4|7 min/);
      expect(list("ha-expansion-panel .range-result").join("")).toContain(
        "Checked 3 of 9 scenarios",
      );
      if (next === 5) expect(pencil()).toBeNull();
    });
  }
  for (const next of [6, 7, 8, 9, 10, 11]) {
    await refresh(next, () => {
      const corrected = next === 7 || next === 9;
      expect(pencil()).toBeNull();
      expect(activeBitterness()).toEqual(
        corrected
          ? ["25,1 IBU", "25 IBU"]
          : next === 11
            ? ["0 IBU", "0 IBU"]
            : ["25 IBU", "28 IBU"],
      );
      expect(summary().textContent).toContain(
        corrected ? "Forecast at brew start" : "Recipe target (SMPH)",
      );
      expect(list(".summary-line > div:last-child > strong")).toEqual([
        next === 11 ? "0 g" : corrected ? "35 g" : "31,5 g",
        next === 11 ? "0 g" : "15 g",
      ]);
      expect(
        list(".summary-line > div:first-child > small").filter((text) => text?.startsWith("AA")),
      ).toEqual(knownAA(true));
      if (corrected) {
        expect(mainRange()).toBeNull();
      } else if (next === 10) {
        expect(mainRange()?.textContent).toMatch(
          /IBU range unavailable.*Checked 0 of 9 scenarios.*budget/is,
        );
        expect(mainRange()?.querySelector(".scale")).toBeNull();
      } else if (next === 11) {
        expect(mainRange()?.textContent).toContain("IBU range · 0");
        expect(mainRange()?.querySelector(".track.point")).toBeTruthy();
        expect(
          [...mainRange()!.querySelectorAll<HTMLElement>(".mark")].map(
            (node) => node.style.insetInlineStart,
          ),
        ).toEqual(["50%", "50%"]);
      } else {
        expect(mainRange()?.textContent).toMatch(
          /IBU range · 20–30.*Checked 3 of 9 scenarios.*Partial coverage/s,
        );
      }
    });
  }
  await refresh(12, () => {
    expect(list(":scope > p")).toEqual(["Manual plan · no IBU forecast"]);
    expect(list(".summary-line > div:first-child > strong")).toEqual([
      "Golding",
      "Golding",
      "Extract",
    ]);
    expect(list(".summary-line > div:first-child > small")).toEqual([
      "60 min before the end",
      "AA 0 → 0%",
      "10 min before the end · Duration: 15 min",
      "Label AA unknown",
      "Harvest year or a packing date is needed.",
      "10 min before the end · Duration: 15 min",
    ]);
    expect(list(".summary-group h4 span:last-child")).toEqual(["31,5 g", "Boil · Step 2"]);
    expect(list(".summary-line > div:last-child > small")).toEqual(["Per recipe: Magnum · 20 g"]);
    expect(list(".summary-line > div:last-child > strong")).toEqual(["31,5 g", "15 g", "2 mL"]);
    expect(mainRange()).toBeNull();
    expect(list("ha-expansion-panel > p").join("\n")).toMatch(
      /12\/01\/2026.*F 0.*10\/15\/2026[\s\S]*12\/02\/2026.*Harvest year/,
    );
  });
  await refresh(13, () => {
    expect(activeBitterness()).toEqual(["24,9 IBU", "28 IBU"]);
    expect(
      list(".summary-line > div:first-child > small").filter((text) => text?.startsWith("AA")),
    ).toEqual(["AA 5,01 → 4,4%", "AA 5,04 → 4,4%", "AA 5,01 → 4,4%"]);
  });
  for (const [next, reference, labels] of [
    [14, false, ["Purchase 11/15/2026", "Purchase 10/15/2026"]],
    [15, true, ["Purchase 11/15/2026", "Purchase 10/15/2026"]],
    [16, false, ["№2", "№1"]],
    [17, true, ["№2", "№1"]],
    [18, false, ["№2", "№1"]],
    [19, true, ["№2", "№1"]],
  ] as const) {
    if (next === 18) {
      // Changes from another catalog owner leave the saved batch snapshots untouched.
      const first = catalog.get(firstPack)!;
      catalog.set(firstPack, { ...first, facts: { ...first.facts, name: "Externally edited" } });
      catalog.delete(secondPack);
    }
    await refresh(next, () => {
      const expected = [labels[0], labels[1], labels[0]];
      const basisLabels = list(reference ? ".reference-addition" : "ha-expansion-panel > p").filter(
        (text) => text?.includes("AA "),
      );
      expect(basisLabels).toHaveLength(3);
      basisLabels.forEach((text, index) =>
        expect(text).toContain("AA 5 → 4,4% · " + expected[index]),
      );
      expect(basisLabels.join("")).not.toMatch(/e2f765c2|4ea490ce/);
      if (!reference) {
        expect(
          list(".summary-line > div:first-child > small").filter((text) => text?.startsWith("AA")),
        ).toEqual(expected.map((label) => "AA 5 → 4,4% · " + label));
      }
    });
  }
});

it("shows only the current saved plan's resolved style through recipe reimports", async () => {
  const planned_at = "2026-12-19T20:17:42Z";
  const batch = {
    batch: {
      id: "batch-style",
      brew: { planned_at, recipe_id: stout.recipe.id },
      recipe_scale: 0.5,
    },
    revision: 1,
    recipe_name: "Dry stout",
  };
  const supported = { edition: 2021, code: "18A", name: "Blonde Ale" };
  const style = { name: "Blonde Ale", style_guide: "BJCP", category_number: 18, style_letter: "A" };
  const replies = [
    { ...batch, recipe_revision: 10, scaling_outdated: true, bjcp_style: supported },
    { ...batch, recipe_revision: 11, scaling_outdated: true },
    {
      ...batch,
      recipe_revision: 12,
      scaling_outdated: false,
      bjcp_style: supported,
      effective_recipe: {
        ...stout.recipe,
        beerjson: { ...stout.recipe.beerjson, style: { ...style, name: "Original recipe name" } },
      },
    },
  ];
  const read = vi.fn(() => replies.shift());
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/get") return read();
    if (type === "brewery/batches/list")
      return [
        {
          batch_id: batch.batch.id,
          recipe_id: stout.recipe.id,
          recipe_name: batch.recipe_name,
          planned_at,
          status: "planned",
          revision: 1,
        },
      ];
    if (type === "brewery/recipes/list") return [];
    throw new Error(type);
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  card.hass = { language: "ru", connection, callWS: callWS as HomeAssistant["callWS"] };
  const root = card.shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const heading = () => root.querySelector(".batch-style, .recipe-style");
  await waitForUi(() => expect(row()).toBeTruthy());
  row()!.click();
  await waitForUi(() =>
    expect(heading()?.textContent).toMatch(/Блонд-эль \(Blonde Ale\).*BJCP 18A/s),
  );
  const refresh = () => {
    connection.dispatchEvent(new Event("disconnected"));
    connection.dispatchEvent(new Event("ready"));
  };
  refresh();
  await waitForUi(() => {
    expect(read).toHaveBeenCalledTimes(2);
    expect(heading()).toBeNull();
  });
  refresh();
  await waitForUi(() => {
    expect(heading()?.textContent).toMatch(/Блонд-эль \(Original recipe name\).*BJCP 18A/s);
    expect(heading()?.textContent).not.toContain("Blonde Ale");
  });
  expect(callWS.mock.calls.map(([{ type }]) => type)).toEqual([
    "brewery/recipes/list",
    "brewery/batches/list",
    "brewery/batches/get",
    "brewery/batches/get",
    "brewery/batches/get",
  ]);
});

it("shows a scaled nonmetric ingredient beside the exact original in the comparison", async () => {
  const scale = 30 / 23;
  const plan = planningReviewFixture("precision-tsp", "precision-tsp");
  await plan.open();
  plan.scaling(true);
  await waitForUi(() => expect(plan.previews).toHaveLength(1));
  const recipe = (value: number) => ({
    ...stout.recipe,
    beerjson: {
      ...stout.recipe.beerjson,
      ingredients: {
        ...stout.recipe.beerjson.ingredients,
        miscellaneous_additions: [
          { name: "Vanilla", type: "flavor", amount: { value, unit: "tsp" } },
          { name: "Other", type: "flavor", amount: { value: 1.234567 * value, unit: "tsp" } },
        ],
      },
    },
  });
  plan.previews[0].resolve({
    recipe_revision: 1,
    recipe_scale: scale,
    volumes: { mash: 30, sparge: 15 * scale },
    original: recipe(1),
    effective: recipe(scale),
  });
  const amounts = (name: string) => {
    const row = [...plan.root().querySelectorAll(".ingredient-table.comparison tbody tr")].find(
      (row) => row.querySelector("th")?.textContent?.trim() === name,
    );
    return [...(row?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent?.trim());
  };
  await waitForUi(() => expect(amounts("Vanilla")).toEqual(["1 US tsp", "1.3 US tsp"]));
  expect(amounts("Other")).toEqual(["1.234567 US tsp", "1.6 US tsp"]);
  expect(plan.writes()).toHaveLength(0);
});

it("explains an unavailable scale from the latest batch read and omits it from the write", async () => {
  const plan = planningReviewFixture("water-basis", "water-basis", 0, () => ({}));
  plan.state.scaleAvailable = false;
  plan.state.basis = { mash: null, sparge: 15 };
  await plan.open();

  const unavailable = () => plan.root().querySelector(".scale-unavailable");
  const why = () => unavailable()?.querySelector("small")?.textContent?.trim();
  const notice = () => plan.root().querySelector(".water-dirty");
  await waitForUi(() => {
    expect(why()).toBe("Could not determine the original mash water volume");
    expect(unavailable()?.querySelector("ha-selector")).toMatchObject({
      value: false,
      disabled: true,
    });
  });
  expect(notice()).toBeNull();
  unavailable()
    ?.querySelector("ha-selector")
    ?.dispatchEvent(new CustomEvent("value-changed", { detail: { value: true } }));
  expect(plan.previews).toHaveLength(0);

  const updateBasis = async (mash: number | null, sparge: number | null, message: string) => {
    plan.state.basis = { mash, sparge };
    plan.state.revision++;
    plan.reconnect();
    await waitForUi(() => expect(why()).toBe(message));
    expect(notice()).toBeNull();
  };
  await updateBasis(23, null, "Could not determine the original sparge water volume");
  await updateBasis(null, null, "Could not determine the original water volumes for scaling");
  plan.state.readFails = true;
  plan.reconnect();
  await waitForUi(() => expect(plan.button("Retry")).toBeTruthy());
  expect(why()).toBeUndefined();
  expect(plan.confirm().disabled).toBe(true);
  plan.state.readFails = false;
  plan.state.revision++;
  plan.state.basis = { mash: 0, sparge: 0 };
  plan.button("Retry")!.click();
  await waitForUi(() =>
    expect(why()).toBe("The original mash and sparge water volumes are both zero"),
  );

  // The backend can permit one zero when the other vessel supplies the scale basis.
  plan.state.scaleAvailable = true;
  plan.state.basis = { mash: 23, sparge: 0 };
  plan.state.revision++;
  plan.reconnect();
  await waitForUi(() => expect(unavailable()).toBeNull());
  expect(plan.root().querySelector("ha-selector")).toHaveProperty("name", "scale_recipe");
  plan.state.scaleAvailable = false;
  await updateBasis(null, null, "Could not determine the original water volumes for scaling");
  plan.enter('input[id$="-mash_water_volume"]', "23.25");
  await waitForUi(() => expect(notice()).not.toBeNull());
  expect(plan.previews).toHaveLength(0);
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  await waitForUi(() =>
    expect(plan.writes()).toEqual([
      {
        type: "brewery/batches/set_water_volumes",
        batch_id: "water-basis",
        expected_revision: 10,
        expected_recipe_revision: plan.state.revision,
        mash_water_volume: 23.25,
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 2,
      },
    ]),
  );
});

it.each(["planning_conflict", "water_plan_outdated"])(
  "hides the scale explanation during a failed refresh after %s",
  async (code) => {
    const save = Promise.withResolvers<never>();
    const get = Promise.withResolvers<void>();
    const id = `water-conflict-${code}`;
    const plan = planningReviewFixture(id, id, 15, () => save.promise);
    plan.state.basis = { mash: null, sparge: null };
    plan.state.scaleAvailable = false;
    await plan.open();
    const why = () => plan.root().querySelector(".scale-unavailable small")?.textContent?.trim();
    const reserve = 'input[id$="-sparge_water_reserve_volume"]';
    await waitForUi(() =>
      expect(why()).toBe("Could not determine the original water volumes for scaling"),
    );
    const reads = () => plan.requests("brewery/batches/get");
    const count = reads().length;
    plan.enter(reserve, "4.125");
    await nextTick();
    plan.confirm().click();
    plan.state.readGate = get.promise;
    save.reject({ code });
    await waitForUi(() => expect(reads()).toHaveLength(count + 1));
    expect(why()).toBeUndefined();
    expect(plan.confirm().disabled).toBe(true);
    expect(plan.input(reserve).value).toBe("4.125");
    get.reject(new Error("Read failed"));
    await waitForUi(() => expect(plan.button("Retry")).toBeTruthy());
    expect(why()).toBeUndefined();
    plan.state.readGate = undefined;
    plan.state.batchRevision++;
    plan.state.basis = { mash: 0, sparge: 0 };
    plan.button("Retry")!.click();
    await waitForUi(() =>
      expect(why()).toBe("The original mash and sparge water volumes are both zero"),
    );
    expect(plan.input(reserve).value).toBe("4.125");
    expect(reads()).toHaveLength(count + 2);
    expect(plan.previews).toHaveLength(0);
    expect(plan.writes()).toEqual([
      {
        type: "brewery/batches/set_water_volumes",
        batch_id: id,
        expected_revision: 10,
        expected_recipe_revision: 1,
        mash_water_volume: 23,
        sparge_water_volume: 15,
        sparge_water_reserve_volume: 4.125,
      },
    ]);
  },
);

it.each(["patch_cooling", "set_water_volumes"])(
  "refreshes an externally started batch after %s refuses the planned mutation",
  async (command) => {
    const plan = planningReviewFixture(command, "saved-batch", 15, () => {
      plan.state.externallyStarted = true;
      plan.state.readFails = true;
      throw { code: "batch_started" };
    });
    plan.state.canStart = true;
    const tab = (name: string) => plan.root().getElementById(`batch-tab-${name}`)!;
    const writes = () => plan.requests(`brewery/batches/${command}`);
    await plan.open(false);
    tab("overview").click();
    await waitForUi(() => expect(plan.button("Start brew")).toHaveProperty("disabled", false));
    tab("technology").click();
    await nextTick();
    if (command === "patch_cooling") {
      const field = [
        ...plan.root().querySelectorAll<HTMLElement & { name: string }>("ha-selector"),
      ].find((element) => element.name === "chiller_type")!;
      changeSelector(field, "immersion");
    } else {
      plan.button("Add water preparation")!.click();
      const field = 'input[id$="-mash_water_volume"]';
      await waitForUi(() => expect(plan.input(field)).toBeTruthy());
      plan.enter(field, "24");
      await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
      plan.confirm().click();
    }
    await waitForUi(() => expect(writes()).toHaveLength(1));
    expect(plan.button("Start brew")).toHaveProperty("disabled", true);
    expect(plan.button("Cancel")).toBeUndefined();
    const retry = await waitForUi(() => {
      const retry = plan.button("Retry");
      expect(retry).toBeTruthy();
      return retry!;
    });
    const read = Promise.withResolvers<void>();
    plan.state.readFails = false;
    plan.state.readGate = read.promise;
    retry.click();
    tab("overview").click();
    await nextTick();
    expect(plan.button("Start brew")).toHaveProperty("disabled", true);
    read.resolve();
    await waitForUi(() => expect(plan.button("Open brew")).toBeTruthy());
    expect(plan.button("Start brew")).toBeUndefined();
    expect(plan.requests("brewery/batches/start")).toHaveLength(0);
    expect(writes()).toHaveLength(1);
  },
);
