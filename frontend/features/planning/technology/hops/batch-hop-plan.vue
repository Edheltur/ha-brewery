<script setup lang="ts">
import { useDelayedPending } from "../../../../shared/components/use-delayed-pending";
import { computed, nextTick, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";
import type { HopWriteRef } from "./hop-write-receipt";
import HopRangeResult from "../../hop-range-result.vue";
import HopPassportPicker from "../../../hops/hop-passport-picker.vue";
import {
  hopAgingReason,
  passportDisplayKey,
  type PassportNumbers,
  readPassportDeadline,
  samePassportValue,
  type HopPassport,
} from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import {
  createQuantityFormatter,
  massInGrams,
  quantityUnitLabel,
} from "../../../../shared/formatting/quantity-format";
import { restoreDeletionFocus } from "../../../../shared/ha/ha-confirm-deletion";
import { pencilIcon } from "../../../../shared/components/pencil-icon";
import DecimalInput from "../../../../shared/forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../../../../shared/forms/form-values";
import {
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"]["result"];
type ScenarioRange = NonNullable<Calculation["scenario_ranges"]>["current"];
type Column = NonNullable<Calculation["label"]>;
type Plan = Commands["brewery/batches/preview_hop_aging"]["result"];
type Dose = Plan["additions"][number];
type PackageSnapshot = Plan["packages"][string];
type EditorRow = NonNullable<Batch["hop_editor_rows"]>[number];
type Row = {
  source: EditorRow;
  dose: Dose;
  grams: string;
  passport?: HopPassport["package"];
  passportRevision?: number;
  pinned?: PackageSnapshot;
};
const props = defineProps<{
  batch: Batch;
  session: ReturnType<typeof useBatchSession>;
  editable: boolean;
  pending: boolean;
  hopWrite: { receipt: HopWriteRef };
  recoveryTarget?: HTMLElement | null;
}>();
const emit = defineEmits<{ focusRecoveryReturn: [] }>();
const { hass, i18n, language, numberFormat, onlineContext } = useRecipeScreenUi();
const t: typeof i18n.value.t = (key, values) => i18n.value.t(key, values);
const format = computed(() =>
  decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format),
);
const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function agingFactor(value: number) {
  return quantities.value.number(value, "1", "hopAgingFactor");
}

function civilDate(value?: string, precision: "month" | "day" = "day") {
  if (!value) return "";
  return new Intl.DateTimeFormat(hass.value?.language ?? "en", {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    ...(precision === "day" ? { day: "2-digit" } : {}),
  }).format(new Date(`${value}${precision === "month" ? "-01" : ""}T00:00:00Z`));
}

const rows = ref<Row[]>();
const editorGroups = computed(() => {
  const groups: {
    use: NonNullable<Hop["timing"]>["use"];
    step?: number;
    entries: { row: Row; index: number }[];
  }[] = [];
  for (const [index, row] of (rows.value ?? []).entries()) {
    const { use, step } = row.source.original.timing ?? {};
    const previous = groups.at(-1);
    if (previous && previous.use === use && previous.step === step) {
      previous.entries.push({ row, index });
    } else {
      groups.push({ use, step, entries: [{ row, index }] });
    }
  }
  return groups;
});
const editing = computed(() => Boolean(rows.value));
const picker = shallowRef<{ index: number; returnTo: HTMLElement }>();
const passportPicker = useTemplateRef<InstanceType<typeof HopPassportPicker>>("passportPicker");
const conflictedPackage = ref<string>();
const editButton = shallowRef<HTMLElement>();
const editHeading = useTemplateRef<HTMLElement>("editHeading");
const canRecheck = computed(
  () =>
    Boolean(hass.value?.user) &&
    onlineContext.value &&
    !props.pending &&
    !props.session.running.value &&
    !(attempted.value?.inFlight && !attempted.value.acknowledged) &&
    hass.value?.connection?.connected !== false,
);
const restoreEditFocus = ref(false);
const aging = shallowRef<Plan>();
const base = shallowRef<Batch>();
const status = ref<"busy" | "uncertain" | "rejected" | "conflict">();
const readConflict = ref(false);
const recheckFailed = ref(false);
const recoveryOutcome = ref<"editor_save_verified" | "editor_save_conflict">();
const busyOperation = ref<"refresh" | "save" | "recheck">();
const showOperation = useDelayedPending(() => busyOperation.value);
const attempted = props.hopWrite.receipt;
const writable = computed(() => props.editable && Boolean(hass.value?.user));
const draftLocked = computed(
  () => !writable.value || status.value === "busy" || Boolean(attempted.value),
);
const blocked = computed(
  () =>
    !writable.value ||
    readConflict.value ||
    props.pending ||
    props.session.reloadRequired.value ||
    !onlineContext.value ||
    status.value === "busy" ||
    Boolean(attempted.value),
);
const summary = computed(() => {
  const recipe =
    props.batch.effective_recipe ??
    ("recipe" in props.batch.batch.brew ? props.batch.batch.brew.recipe : undefined);
  return recipe?.beerjson.ingredients.hop_additions ?? [];
});
const saved = computed(() => props.batch.batch.hop_plan);
const reviewedPackages = computed(() => base.value?.batch.hop_plan?.packages);
const assignmentChanged = computed(() => rows.value?.some(pinnedAssignmentChanged) ?? false);
const historical = computed(() => "recipe" in props.batch.batch.brew);
const referenceOnly = computed(
  () =>
    props.batch.hop_plan_outdated ||
    (historical.value && props.batch.batch.hop_plan_at_start !== "plan"),
);
const activePlan = computed(() => (referenceOnly.value ? undefined : saved.value));
const correction = computed(() =>
  historical.value && activePlan.value ? props.batch.batch.hop_correction : undefined,
);
const summaryForecast = computed(() => props.batch.effective_hop_ibu);
const summaryTarget = computed(() =>
  correction.value ? activePlan.value?.forecast?.baseline_ibu : activePlan.value?.target_ibu,
);
const summaryBasis = computed(() => correction.value?.forecast ?? activePlan.value?.forecast);
const knownIssues = computed(() => {
  const reason = activePlan.value?.unavailable_reason;
  return reason && reason !== "manual_plan"
    ? i18n.value.translateOptional(`hop_plan.${reason}`)
    : undefined;
});
const activeSnapshots = computed(() =>
  summaryGroups.value.flatMap(({ rows }) =>
    rows.flatMap(({ index, hop, snapshot }) => (snapshot ? [{ index, hop, snapshot }] : [])),
  ),
);

const referenceRows = computed(() => {
  const plan = referenceOnly.value ? saved.value : undefined;
  return (plan?.additions ?? []).map((dose) => ({
    dose,
    timing: timing(plan?.basis?.additions?.[dose.recipe_addition_index] ?? {}),
    snapshot: dose.package_id ? plan?.packages[dose.package_id] : undefined,
  }));
});

type Hop = (typeof summary.value)[number];
type SummaryRow = { index: number; hop: Hop; original?: Hop; snapshot?: PackageSnapshot };
type SummaryGroup = {
  index: number;
  use: NonNullable<Hop["timing"]>["use"];
  step: number | undefined;
  rows: SummaryRow[];
  total: number | undefined;
};
const summaryGroups = computed(() => {
  const brew = props.batch.batch.brew;
  const originals = "recipe" in brew ? brew.recipe.beerjson.ingredients.hop_additions : undefined;
  const packages = new Map(
    activePlan.value?.additions.map(({ recipe_addition_index, package_id }) => [
      recipe_addition_index,
      package_id,
    ]),
  );
  const groups: SummaryGroup[] = [];
  for (const [index, hop] of summary.value.entries()) {
    const { use, step } = hop.timing ?? {};
    const previous = groups.at(-1);
    const group =
      previous && previous.use === use && previous.step === step
        ? previous
        : { index, use, step, rows: [], total: 0 };
    if (group !== previous) groups.push(group);
    const grams = hop.amount && massInGrams(hop.amount);
    group.total =
      group.total === undefined || grams === undefined ? undefined : group.total + grams;
    const id = packages.get(index);
    group.rows.push({
      index,
      hop,
      original: originals?.[index] ?? props.batch.hop_editor_rows?.[index]?.original,
      snapshot: id ? activePlan.value?.packages[id] : undefined,
    });
  }
  return groups;
});

function summaryDose(amount: Hop["amount"]): string {
  if (!amount) return "—";
  const grams = massInGrams(amount);
  return grams === undefined
    ? quantity(amount)
    : (quantities.value.quantity({ unit: "g", value: grams }, "ingredientDose") ?? "—");
}

function changedDose(hop: Hop, original: Hop) {
  const grams = hop.amount && massInGrams(hop.amount);
  const originalGrams = original.amount && massInGrams(original.amount);
  if (grams !== undefined && originalGrams !== undefined) return grams !== originalGrams;
  return !samePassportValue(hop.amount, original.amount);
}

function snapshotAA(snapshot: PackageSnapshot) {
  const label = snapshot.passport.facts.declared_aa_pct;
  if (label === undefined) return t("hop_passport.unknown_aa");
  const remaining = snapshot.aging?.remaining_aa;
  const aa = (value: number) => quantities.value.number(value, "%", "hopRemainingAlpha");
  return `AA ${aa(label)}${remaining == null ? "" : ` → ${aa(remaining * 100)}`}%`;
}

function snapshotIssue(snapshot: PackageSnapshot) {
  if (snapshot.aging) return;
  const reason = hopAgingReason(snapshot.unavailable_reason);
  return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
}

function snapshotBasisLines(snapshot: PackageSnapshot) {
  const { aging, passport } = snapshot;
  const assessed = t("hop_plan.estimated_on", { date: civilDate(snapshot.evaluated_on) });
  if (!aging) return [assessed, snapshotIssue(snapshot)].filter(Boolean);
  const { retail_storage: retail, home_storage: home } = passport.facts;
  const temperature = (value: number) => `${format.value(value)} °C`;
  return [
    assessed,
    `F ${agingFactor(aging.factor)}`,
    aging.purchase && `${t("hop_passport.month_basis")} (${civilDate(aging.purchase)})`,
    aging.retail === null && t("hop_passport.unknown_repacking_basis"),
    aging.retail &&
      `${t("hop_passport.retail_temp")} ${[
        retail?.temperature_c === undefined
          ? t("hop_passport.retail_default")
          : temperature(retail.temperature_c),
        t("hop_passport.retail_vacuum_assumption"),
      ].join(" · ")}`,
    aging.purchase &&
      `${t("hop_passport.home_temp")} ${[
        home?.temperature_c === undefined
          ? t("hop_passport.home_default")
          : temperature(home.temperature_c),
        home?.packaging ? t(`hop_passport.${home.packaging}`) : t("hop_passport.packaging_default"),
      ].join(" · ")}`,
  ].filter(Boolean);
}

function snapshotBasis(snapshot: PackageSnapshot) {
  return snapshotBasisLines(snapshot).join(" · ");
}

function acceptedRange(range: ScenarioRange | undefined) {
  if (!range) return;
  const { bounds, coverage, reason } = range;
  return {
    ...(bounds && { lower_ibu: bounds.lower_ibu, upper_ibu: bounds.upper_ibu }),
    coverage,
    ...(reason !== undefined && { reason }),
  };
}
const editTrigger = useTemplateRef<HTMLElement>("editTrigger");
const recoveryButton = useTemplateRef<HTMLElement>("recoveryButton");
let restoreRecoveryFocus = false;
const reviewButton = useTemplateRef<HTMLElement>("reviewButton");
const conflictMessage = useTemplateRef<HTMLElement>("conflictMessage");
const cancelButton = useTemplateRef<HTMLElement>("cancelButton");
const revisionChanged = computed(
  () =>
    base.value &&
    (base.value.revision !== props.batch.revision ||
      base.value.recipe_revision !== props.batch.recipe_revision),
);

const basisChanged = computed(
  () => revisionChanged.value || (status.value === "conflict" && !readConflict.value),
);

watch(
  () => hass.value?.user?.id,
  () => {
    close(false);
    packageNumbers.value = new Map();
    // Keep an unknown submitted write gated by a read in the new context.
    if (attempted.value) props.session.reloadRequired.value = true;
  },
  { flush: "sync" },
);
watch(
  writable,
  (allowed) => {
    if (!allowed && editing.value) close(false);
  },
  { flush: "sync" },
);
function requireReadback() {
  recheckFailed.value = false;
  readConflict.value = true;
  props.session.reloadRequired.value = true;
  status.value = "conflict";
}
function open(event: Event) {
  if (blocked.value || !props.batch.hop_editor_rows?.length) return;
  recoveryOutcome.value = undefined;
  restoreEditFocus.value = false;
  editButton.value = event.currentTarget as HTMLElement;
  base.value = props.batch;
  rows.value = props.batch.hop_editor_rows.map((source) => ({
    source,
    dose: { ...source.dose },
    grams: source.dose.grams === undefined ? "" : format.value(source.dose.grams),
    passport: source.dose.package_id
      ? reviewedPackages.value?.[source.dose.package_id]?.passport
      : undefined,
    pinned: source.dose.package_id ? reviewedPackages.value?.[source.dose.package_id] : undefined,
  }));
  void nextTick(() => editHeading.value?.focus({ preventScroll: true }));
}
function close(focus = true) {
  rows.value = undefined;
  basisPresented.value = false;
  conflictedPackage.value = undefined;
  picker.value = undefined;
  aging.value = undefined;
  refreshAging.value = false;
  refreshError.value = false;
  calculationError.value = undefined;
  calculationStale.value = false;
  base.value = undefined;
  if (!attempted.value) status.value = undefined;
  restoreEditFocus.value = focus;
}
watch(
  [blocked, restoreEditFocus],
  ([isBlocked, restore]) => {
    const trigger = editButton.value;
    if (isBlocked || !restore || !trigger) return;
    restoreEditFocus.value = false;
    void restoreDeletionFocus(trigger, () => !editing.value && !blocked.value);
  },
  { flush: "post" },
);

function back() {
  if (picker.value) passportPicker.value?.back();
  else if (editing.value && !attempted.value && status.value !== "busy") close();
  else return false;
  return true;
}
const unresolved = computed(() => Boolean(attempted.value || readConflict.value));
defineExpose({ back, editing, unresolved, acceptBatchRead });

function closePicker() {
  const target = picker.value?.returnTo;
  picker.value = undefined;
  if (target) void nextTick(() => restoreDeletionFocus(target, () => !picker.value));
}
function currentPin(row: Row) {
  const id = row.dose.package_id;
  return id ? reviewedPackages.value?.[id] : undefined;
}

function pinnedAssignmentChanged(row: Row) {
  return !samePassportValue(row.pinned, currentPin(row));
}

function assignPassport(
  packageId: string,
  passport: HopPassport["package"],
  pinned?: PackageSnapshot,
  revision?: number,
) {
  for (const assigned of rows.value ?? []) {
    if (assigned.dose.package_id !== packageId) continue;
    assigned.passport = passport;
    assigned.pinned = pinned;
    assigned.passportRevision = revision;
    assigned.dose.variety = passport.facts.name;
  }
  if (conflictedPackage.value === packageId) conflictedPackage.value = undefined;
  aging.value = undefined;
}

function confirmPin(row: Row) {
  const pinned = currentPin(row);
  if (blocked.value || basisChanged.value || !pinned || !pinnedAssignmentChanged(row)) return;
  assignPassport(pinned.passport.id, pinned.passport, pinned);
}

function selectPackage(passport: HopPassport | null) {
  const active = picker.value;
  const row = active && rows.value?.[active.index];
  if (!row || blocked.value) return;
  const previousId = row.dose.package_id;
  if (passport) {
    const packageId = passport.package.id;
    const pinned = reviewedPackages.value?.[packageId];
    if (
      pinned &&
      rows.value?.some(
        (assigned) => assigned.dose.package_id === packageId && pinnedAssignmentChanged(assigned),
      )
    ) {
      closePicker();
      return;
    }
    row.dose.package_id = packageId;
    assignPassport(
      packageId,
      pinned?.passport ?? passport.package,
      pinned,
      pinned ? undefined : passport.revision,
    );
  } else {
    delete row.dose.package_id;
    row.passport = undefined;
    row.pinned = undefined;
    row.passportRevision = undefined;
    row.dose.variety = row.source.original.name;
  }
  if (
    conflictedPackage.value === previousId &&
    !rows.value?.some((assigned) => assigned.dose.package_id === previousId)
  )
    conflictedPackage.value = undefined;
  aging.value = undefined;
  closePicker();
}

const additions = computed(() => {
  if (!rows.value) return undefined;
  const doses: Dose[] = [];
  for (const row of rows.value) {
    const variety = row.dose.variety.trim();
    if (!variety) return undefined;
    if (row.dose.unsupported_amount) {
      doses.push({ ...row.dose, variety });
    } else {
      const grams = parseDecimal(row.grams);
      if (grams === undefined || grams < 0) return undefined;
      doses.push({ ...row.dose, variety, grams });
    }
  }
  return doses;
});

const calculation = shallowRef<Calculation>();
const basisPresented = ref(false);
// Keep the panel's own disclosure and keyboard focus while its facts are replaced.
watch(
  calculation,
  (result) => {
    if (result) basisPresented.value = true;
  },
  { flush: "sync" },
);
const calculationError = ref<"failed" | "timeout">();
const calculationStale = ref(false);
const searchResult = ref(false);
const resultHeading = useTemplateRef<HTMLElement>("resultHeading");
const basisPanel = useTemplateRef<HTMLElement>("basisPanel");
const comparisonActions = useTemplateRef<HTMLElement>("comparisonActions");
const previewScheduled = ref(false);
const saveButton = useTemplateRef<HTMLElement>("saveButton");
const calculationPending = ref<"preview" | "search" | "range">();
const refreshAging = ref(false);
const refreshError = ref(false);
const calculationRequest = computed(() => {
  const snapshot = base.value;
  if (
    !snapshot ||
    snapshot.recipe_revision === undefined ||
    !additions.value ||
    basisChanged.value ||
    assignmentChanged.value ||
    conflictedPackage.value ||
    !writable.value ||
    !onlineContext.value ||
    props.session.reloadRequired.value
  )
    return undefined;
  return {
    batch_id: snapshot.batch.id,
    expected_revision: snapshot.revision,
    expected_recipe_revision: snapshot.recipe_revision,
    additions: additions.value,
    refresh_aging: refreshAging.value,
    package_revisions: Object.fromEntries(
      (rows.value ?? []).flatMap(({ passport, passportRevision }) =>
        passport && passportRevision !== undefined ? [[passport.id, passportRevision]] : [],
      ),
    ),
  };
});
const calculationKey = computed(() => {
  if (!calculationRequest.value) return undefined;
  return JSON.stringify([calculationRequest.value, hass.value?.user?.id]);
});
let presentedKey: string | undefined;
let previewTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let writeGeneration = 0;
let disposed = false;
watch(
  [calculationKey, () => hass.value?.connection, () => base.value],
  () => {
    generation++;
    presentedKey = undefined;
    calculation.value = undefined;
    searchResult.value = false;
    calculationError.value = undefined;
    calculationStale.value = false;
    schedulePreview();
  },
  { flush: "sync" },
);
watch(
  () => props.batch.batch.id,
  () => close(false),
  { flush: "sync" },
);

watch(blocked, schedulePreview);
onScopeDispose(() => {
  disposed = true;
  generation++;
  clearTimeout(previewTimer);
});

function schedulePreview() {
  clearTimeout(previewTimer);
  previewScheduled.value = false;
  if (
    disposed ||
    blocked.value ||
    !calculationKey.value ||
    presentedKey === calculationKey.value ||
    attempted.value
  )
    return;
  previewScheduled.value = true;
  previewTimer = setTimeout(() => {
    previewScheduled.value = false;
    void calculate(false);
  }, 180);
}

function invalidateCalculation() {
  calculation.value = undefined;
  searchResult.value = false;
  calculationError.value = undefined;
  calculationStale.value = true;
}

async function calculate(search: boolean, range = false) {
  const client = hass.value;
  const request = calculationRequest.value;
  const key = calculationKey.value;
  if (!client || !request || !key || calculationPending.value || attempted.value || blocked.value)
    return;
  if (!search && !range && presentedKey === key) return;
  presentedKey = key;
  const editorGeneration = generation;
  const writeAtRequest = writeGeneration;
  const epoch = props.session.connectionEpoch;
  const current = () =>
    !disposed &&
    !props.session.disposed &&
    epoch === props.session.connectionEpoch &&
    editorGeneration === generation &&
    key === calculationKey.value;
  calculationPending.value = range ? "range" : search ? "search" : "preview";
  const previous = calculation.value;
  try {
    const response = await readPassportDeadline(
      range
        ? callBreweryWS(client, {
            type: "brewery/batches/range_hop_calculation",
            ...request,
            ...(previous?.comparison_id && { comparison_id: previous.comparison_id }),
          })
        : callBreweryWS(client, {
            type: search
              ? "brewery/batches/search_hop_calculation"
              : "brewery/batches/preview_hop_calculation",
            ...request,
          }),
    );
    if (
      !current() ||
      writeAtRequest !== writeGeneration ||
      !response ||
      response.batch_id !== request.batch_id ||
      response.batch_revision !== request.expected_revision ||
      response.recipe_revision !== request.expected_recipe_revision
    )
      return;
    calculationError.value = undefined;
    calculationStale.value = false;
    calculation.value = response;
    if (!range) searchResult.value = search;
    aging.value = response.draft;
  } catch (error) {
    if (!current() || writeAtRequest !== writeGeneration) return;
    const code = wsErrorCode(error);
    if (code === "planning_conflict") {
      requireReadback();
    } else {
      if (code === "hop_calculation_stale" || code === "hop_confirmation_stale") {
        invalidateCalculation();
      } else {
        calculationError.value = code === "hop_calculation_timeout" ? "timeout" : "failed";
      }
    }
  } finally {
    calculationPending.value = undefined;
    schedulePreview();
  }
}

const previewUpdating = computed(
  () =>
    calculationPending.value === "preview" || (!calculationPending.value && previewScheduled.value),
);
const estimatedRows = computed(() =>
  (rows.value ?? []).flatMap((row) => {
    const snapshot = estimate(row);
    return snapshot ? [{ row, snapshot }] : [];
  }),
);
const evaluationDates = computed(
  () => new Set(estimatedRows.value.map(({ snapshot }) => snapshot.evaluated_on)),
);
const commonEvaluationDate = computed(() => {
  const assigned = rows.value?.filter((row) => row.dose.package_id).length;
  return estimatedRows.value.length === assigned && evaluationDates.value.size === 1
    ? estimatedRows.value[0]?.snapshot.evaluated_on
    : undefined;
});
const basisVisible = computed(() =>
  Boolean(
    calculation.value ||
    (basisPresented.value && previewUpdating.value) ||
    estimatedRows.value.length,
  ),
);
watch([calculation, basisVisible], () => {
  const root = resultHeading.value?.getRootNode() as Document | ShadowRoot | undefined;
  const active = root?.activeElement;
  if (!active) return;
  if (!basisVisible.value && basisPanel.value?.contains(active)) {
    resultHeading.value?.focus({ preventScroll: true });
  } else if (comparisonActions.value?.contains(active)) {
    void nextTick(() => {
      if (!active.isConnected) resultHeading.value?.focus({ preventScroll: true });
    });
  }
});
const agingDirection = computed(() => {
  const direction = calculation.value?.direction;
  return direction === "increase" || direction === "decrease" ? direction : "unknown";
});

const authorIbu = computed(() => (calculation.value?.draft ?? aging.value)?.author_ibu?.value);
const conditions = computed(() => calculation.value?.draft.basis?.conditions);
const usesPelletAssumption = computed(() => {
  const result = calculation.value;
  return (
    result &&
    rows.value?.some((row) => {
      const id = row.dose.package_id;
      const passport = id ? result.draft.packages[id]?.passport : undefined;
      return (
        row.source.original.form === undefined ||
        (passport !== undefined && passport.facts.form === undefined)
      );
    })
  );
});

function applyColumn(kind: "label" | "aged") {
  const draft = rows.value;
  const column = calculation.value?.[kind];
  if (!draft || !column || blocked.value || !applicable(kind, column)) return;
  saveButton.value?.focus({ preventScroll: true });
  for (const [index, row] of draft.entries()) {
    const grams = column.grams[index];
    if (grams != null && !row.dose.unsupported_amount) row.grams = format.value(grams);
  }
}

function proposed(column: Column) {
  return (
    column.status === "confirmed" ||
    (column.status === "unreachable" && column.improved_at_limit === true)
  );
}

function applicable(kind: "label" | "aged", column: Column) {
  return (
    (kind !== "aged" || calculation.value?.direction !== "neutral") &&
    proposed(column) &&
    column.grams.length === rows.value?.length &&
    rows.value.every((row, index) => row.dose.unsupported_amount || column.grams[index] != null)
  );
}

const comparisonKinds = ["label", "aged"] as const;
const allDoseKinds = ["recipe_dose", ...comparisonKinds, "current_dose"] as const;
const dosesChanged = computed(() =>
  rows.value?.some((row) => {
    const original = row.source.original;
    const amount = original.amount && massInGrams(original.amount);
    return (
      row.dose.variety !== original.name ||
      (!row.dose.unsupported_amount && parseDecimal(row.grams) !== amount)
    );
  }),
);
function comparisonRange(kind: "original" | (typeof comparisonKinds)[number]) {
  const ranges = calculation.value?.scenario_ranges;
  const range = ranges?.[kind];
  return range?.bounds && !samePassportValue(range, ranges?.current) ? range : undefined;
}

const alternatives = computed(() =>
  comparisonKinds.filter((kind) => {
    const result = calculation.value;
    const column = result?.[kind];
    if (!column || !result) return false;
    if (
      kind === "aged" &&
      !proposed(column) &&
      column.forecast.ibu_42 === undefined &&
      samePassportValue(column.grams, result.label?.grams) &&
      !result.scenario_ranges?.aged?.bounds
    )
      return false;
    return (
      column.grams.some(
        (grams, index) => grams != null && grams !== parseDecimal(rows.value?.[index]?.grams ?? ""),
      ) ||
      (column.forecast.ibu_42 !== undefined && column.forecast.ibu_42 !== result.current.ibu_42) ||
      (kind === "label" &&
        column.scenario_forecast.ibu_42 !== undefined &&
        column.scenario_forecast.ibu_42 !== column.forecast.ibu_42) ||
      Boolean(comparisonRange(kind))
    );
  }),
);
const doseKinds = computed(() => [
  "recipe_dose" as const,
  ...alternatives.value.filter((kind) =>
    calculation.value?.[kind]?.grams.some((grams) => grams != null),
  ),
  "current_dose" as const,
]);
const suppressedSearchStatuses = computed(() => {
  const result = calculation.value;
  if (!result || !searchResult.value) return [];
  return [
    ...new Set(
      comparisonKinds.flatMap((kind) => {
        const status = result[kind]?.status;
        return status &&
          status !== "confirmed" &&
          !alternatives.value.includes(kind) &&
          !forecastReasons.value.some((reason) => reason === status)
          ? [status]
          : [];
      }),
    ),
  ];
});
const originalRange = computed(() => comparisonRange("original"));
const searchConfirmed = computed(() =>
  comparisonKinds.some((kind) => calculation.value?.[kind]?.status === "confirmed"),
);
const rangeDetails = computed(() => {
  const ranges = calculation.value?.scenario_ranges;
  if (!ranges) return [];
  const entries = [
    ["current_comparison", ranges.current],
    ["original_comparison", ranges.original],
    ["label", ranges.label],
    ["aged", ranges.aged],
  ] as const;
  const unbounded = entries.filter(([, range]) => range && !range.bounds);
  return [...new Set(unbounded.map(([, range]) => range?.coverage ?? "0/?"))].map((coverage) => ({
    coverage,
    labels: unbounded
      .filter(([, range]) => (range?.coverage ?? "0/?") === coverage)
      .map(([key]) => t(`hop_plan.${key}`)),
  }));
});
const forecastReasons = computed<Exclude<Calculation["current"]["status"], "available">[]>(() => {
  const result = calculation.value;
  if (!result) return [];
  const forecasts = [
    result.target,
    result.current,
    result.original,
    result.label?.scenario_forecast,
    result.label?.forecast,
    result.aged?.forecast,
  ];
  const ranges: (ScenarioRange | undefined)[] = Object.values(result.scenario_ranges ?? {});
  return [
    ...new Set<Exclude<Calculation["current"]["status"], "available">>([
      ...forecasts.flatMap((forecast) =>
        forecast && forecast.ibu_42 === undefined && forecast.status !== "available"
          ? [forecast.status]
          : [],
      ),
      ...ranges.flatMap((range) =>
        range?.reason &&
        !range.bounds &&
        !ranges.some((other) => other?.bounds && other.reason === range.reason)
          ? [range.reason]
          : [],
      ),
    ]),
  ];
});
const missingDetails = computed(
  () => calculation.value?.missing_inputs?.map((reason) => t(`hop_plan.missing_${reason}`)) ?? [],
);
const agingDetails = computed(() => {
  const result = calculation.value;
  if (!result || missingDetails.value.length) return [];
  const reasons = rows.value?.flatMap((row, index) => {
    const affected =
      (result.current.status === "missing_input" && Number(parseDecimal(row.grams)) > 0) ||
      (result.original.status === "missing_input" &&
        Number(row.source.original.amount?.value) > 0) ||
      (result.label?.forecast.status === "missing_input" &&
        Number(result.label.grams[index]) > 0) ||
      (result.aged?.forecast.status === "missing_input" && Number(result.aged.grams[index]) > 0);
    if (!affected || row.dose.unsupported_amount) return [];
    if (!row.dose.package_id) return [t("hop_plan.missing_package")];
    return estimate(row)?.aging ? [] : [unavailableAging(row)];
  });
  return [...new Set(reasons)];
});
const hasCorrectionGroup = computed(() =>
  rows.value?.some(
    (row) =>
      row.source.correctable &&
      !row.dose.unsupported_amount &&
      row.dose.in_correction_group &&
      row.source.original.amount?.value !== undefined &&
      row.source.original.amount.value > 0,
  ),
);

function forecastText(forecast?: Calculation["current"]) {
  return forecast?.ibu_42 === undefined ? "—" : ibuText(forecast.ibu_42);
}

function doseText(row: Row, index: number, kind: (typeof allDoseKinds)[number]) {
  if (kind === "recipe_dose") {
    const amount = row.source.original.amount;
    return row.dose.unsupported_amount
      ? quantity(amount)
      : (quantities.value.quantity(amount, "ingredientDose") ?? "—");
  }
  if (row.dose.unsupported_amount) return quantity(row.dose.unsupported_amount);
  const column = kind === "label" || kind === "aged" ? calculation.value?.[kind] : undefined;
  const grams = kind === "current_dose" ? parseDecimal(row.grams) : column?.grams[index];
  return grams == null
    ? "—"
    : quantities.value.quantity({ unit: "g", value: grams }, "ingredientDose");
}

function ibuText(ibu: number) {
  return `${format.value(Math.round(ibu * 10) / 10)} IBU`;
}

function rangeText(range: ScenarioRange, labelOnly = false) {
  const { bounds, coverage, reason } = range;
  const lower = bounds && ibuText(bounds.lower_ibu);
  const upper = bounds && ibuText(bounds.upper_ibu);
  const value =
    lower && upper
      ? lower === upper
        ? lower
        : `${lower} – ${upper}`
      : (t("hop_plan.range_unavailable") ?? "");
  const label = t(labelOnly ? "hop_plan.range_label_result" : "hop_plan.range_result", {
    value,
    coverage: coverage ?? "0/?",
  });
  const [covered, total] = coverage?.split("/") ?? [];
  return [
    label,
    (coverage === undefined || covered !== total) && t("hop_plan.range_partial"),
    reason && t(`hop_plan.${reason}`),
  ]
    .filter(Boolean)
    .join(" · ");
}

function reconcile(snapshot: Batch, before: NonNullable<typeof attempted.value>) {
  const plan = snapshot.batch.hop_plan;
  const ack = before?.acknowledged;
  const confirmed =
    snapshot.revision > before.revision &&
    (ack
      ? samePassportValue(plan, ack.plan)
      : samePassportValue(plan?.additions, before.additions) &&
        (before.calculation
          ? plan?.forecast?.baseline_ibu === before.calculation.current.ibu_42 &&
            plan?.forecast?.model_version === before.calculation.model &&
            samePassportValue(
              plan?.forecast?.range,
              acceptedRange(before.calculation.scenario_ranges?.current),
            ) &&
            plan?.target_ibu === before.calculation.target.ibu_42 &&
            samePassportValue(plan?.basis, before.calculation.draft.basis)
          : !plan?.forecast) &&
        // The same passport and date alone cannot establish the evaluated snapshot.
        before.packages.every(({ id, evaluatedOn, snapshot: expected }) => {
          const actual = plan?.packages[id];
          return (
            expected !== undefined &&
            evaluatedOn !== undefined &&
            actual?.evaluated_on === evaluatedOn &&
            samePassportValue(actual, expected)
          );
        }));
  attempted.value = undefined;
  status.value = undefined;
  if (confirmed) close();
  else if (base.value) status.value = "conflict";
  return confirmed;
}

function acceptBatchRead(snapshot: Batch, client: HomeAssistant): boolean {
  if (!unresolved.value) return true;
  const before = attempted.value;
  const active = hass.value;
  if (
    !active?.user ||
    !client.user ||
    active.user.id !== client.user.id ||
    active.user.is_admin !== client.user.is_admin ||
    active.connection !== client.connection ||
    active.connection?.connected === false ||
    (before?.inFlight && !before.acknowledged) ||
    snapshot.batch.id !== props.batch.batch.id ||
    snapshot.revision <
      Math.max(before?.acknowledged?.revision ?? before?.revision ?? 0, props.batch.revision)
  ) {
    props.session.reloadRequired.value = true;
    return false;
  }
  const button = recoveryButton.value;
  const root = button?.getRootNode() as Document | ShadowRoot | undefined;
  const restoreFocus =
    root?.activeElement === button || (restoreRecoveryFocus && !root?.activeElement);
  restoreRecoveryFocus = false;
  recheckFailed.value = false;
  readConflict.value = false;
  if (before) {
    const confirmed = reconcile(snapshot, before);
    if (!editing.value && busyOperation.value !== "save") {
      recoveryOutcome.value = confirmed ? "editor_save_verified" : "editor_save_conflict";
    }
  } else {
    status.value = editing.value ? "conflict" : undefined;
  }
  if (restoreFocus) {
    void nextTick(() => {
      if (props.recoveryTarget) {
        emit("focusRecoveryReturn");
        return;
      }
      const target = editing.value
        ? (reviewButton.value ?? cancelButton.value ?? conflictMessage.value)
        : (editTrigger.value ?? editHeading.value);
      if (target) void restoreDeletionFocus(target, () => !unresolved.value);
    });
  }
  return true;
}

let recheckToken: symbol | undefined;
function recheck() {
  if (!canRecheck.value || !unresolved.value) return;
  restoreRecoveryFocus ||= recoveryButton.value?.matches(":focus-within") ?? false;
  void props.session.run(async (client) => {
    const epoch = props.session.connectionEpoch;
    const user = client.user;
    const token = (recheckToken = Symbol());
    const current = () =>
      !props.session.disposed &&
      epoch === props.session.connectionEpoch &&
      user?.id === hass.value?.user?.id &&
      Boolean(hass.value?.user);
    busyOperation.value = "recheck";
    status.value = "busy";
    try {
      await props.session.read(client, true, readPassportDeadline);
      if (current() && unresolved.value) recheckFailed.value = true;
    } catch (error) {
      if (!current()) return;
      if (wsErrorCode(error) === "batch_not_found") throw error;
      recheckFailed.value = true;
    } finally {
      if (token === recheckToken) {
        busyOperation.value = undefined;
        if (status.value === "busy") status.value = attempted.value ? "uncertain" : "conflict";
      }
    }
  }, true);
}

function reviewChanges() {
  if (blocked.value || !canReview.value) return;
  base.value = props.batch;
  aging.value = undefined;
  status.value = undefined;
}
const canReview = computed(
  () =>
    base.value &&
    props.batch.hop_editor_rows &&
    samePassportValue(
      base.value.hop_editor_rows?.map(({ original }) => original),
      props.batch.hop_editor_rows.map(({ original }) => original),
    ),
);

const refused = new Set([
  "unauthorized",
  "invalid_format",
  "planning_unavailable",
  "invalid_planning",
  "invalid_planning_field",
  "recipe_not_found",
]);

function submit(preview: boolean) {
  const draft = additions.value;
  const snapshot = base.value;
  const confirmed = calculation.value?.confirmation_id ? calculation.value : undefined;
  if (
    blocked.value ||
    Boolean(!preview && confirmed && calculationPending.value) ||
    conflictedPackage.value ||
    assignmentChanged.value ||
    basisChanged.value ||
    !draft ||
    snapshot?.recipe_revision === undefined
  )
    return;
  const selected = (rows.value ?? []).flatMap(({ passport, passportRevision }) =>
    passport && passportRevision !== undefined ? [{ passport, passportRevision }] : [],
  );
  const request = {
    package_revisions: Object.fromEntries(
      selected.map(({ passport, passportRevision }) => [passport.id, passportRevision]),
    ),
    batch_id: snapshot.batch.id,
    expected_revision: snapshot.revision,
    expected_recipe_revision: snapshot.recipe_revision,
    additions: draft,
  };
  void props.session.run(async (client) => {
    const epoch = props.session.connectionEpoch;
    const user = client.user?.id;
    const current = () =>
      !props.session.disposed &&
      onlineContext.value &&
      epoch === props.session.connectionEpoch &&
      hass.value?.user?.id === user;
    busyOperation.value = preview ? "refresh" : "save";
    status.value = "busy";
    if (!preview) {
      writeGeneration++;
      // The form already carries the canonical calendar date in HA's zone.
      const plannedAt = snapshot.edit_form?.data.planned_at;
      const plannedDay = typeof plannedAt === "string" ? plannedAt.slice(0, 10) : undefined;
      attempted.value = {
        inFlight: true,
        additions: draft,
        batchId: snapshot.batch.id,
        calculation: confirmed,
        revision: snapshot.revision,
        packages: (rows.value ?? []).flatMap((row) => {
          const id = row.dose.package_id;
          if (!id) return [];
          const expected = confirmed?.draft.packages[id] ?? aging.value?.packages[id] ?? row.pinned;
          return [
            {
              id,
              evaluatedOn: row.pinned ? expected?.evaluated_on : plannedDay,
              snapshot: expected,
            },
          ];
        }),
      };
    }
    const receipt = preview ? undefined : attempted.value;
    try {
      if (preview) {
        const response = await readPassportDeadline(
          callBreweryWS(client, {
            type: "brewery/batches/preview_hop_aging",
            ...request,
          }),
        );
        if (current() && writable.value && base.value === snapshot) {
          aging.value = response;
          refreshError.value = false;
          refreshAging.value = true;
        }
        return;
      }
      const ack = await readPassportDeadline(
        callBreweryWS(client, {
          type: "brewery/batches/save_hop_plan",
          ...request,
          refresh_aging: refreshAging.value,
          ...(confirmed && { confirmation_id: confirmed.confirmation_id }),
        }),
      );
      if (!receipt || attempted.value !== receipt) return;
      attempted.value = {
        ...receipt,
        acknowledged: { revision: ack.revision, plan: ack.batch.hop_plan },
      };
      if (!current() || !writable.value) return;
      await props.session.read(client, true, readPassportDeadline);
    } catch (error) {
      if (!current()) return;
      const code = wsErrorCode(error);
      const conflict = error as { translation_placeholders?: { package_id?: unknown } };
      const packageId = conflict?.translation_placeholders?.package_id;
      if (!attempted.value?.acknowledged && code === "hop_confirmation_stale") {
        attempted.value = undefined;
        invalidateCalculation();
        status.value = undefined;
      } else if (
        !attempted.value?.acknowledged &&
        code === "hop_plan_passport_conflict" &&
        typeof packageId === "string"
      ) {
        attempted.value = undefined;
        aging.value = undefined;
        status.value = undefined;
        conflictedPackage.value = packageId;
      } else if (!attempted.value?.acknowledged && typeof code === "string" && refused.has(code)) {
        attempted.value = undefined;
        status.value = "rejected";
      } else if (preview) {
        if (code === "planning_conflict") requireReadback();
        else refreshError.value = true;
      }
    } finally {
      busyOperation.value = undefined;
      if (status.value === "busy") status.value = attempted.value ? "uncertain" : undefined;
      const pendingReceipt = attempted.value;
      if (receipt && pendingReceipt?.additions === receipt.additions) {
        attempted.value = { ...pendingReceipt, inFlight: false };
        props.session.reloadRequired.value = true;
      }
    }
  });
}

function timing(original: { timing?: EditorRow["original"]["timing"] }, grouped = false) {
  const { use, time, duration, step, continuous, specific_gravity, pH } = original.timing ?? {};
  const timeKey =
    continuous || specific_gravity || pH || !use
      ? "time"
      : use === "add_to_boil"
        ? grouped
          ? "hop_summary_before_end"
          : "before_step_end"
        : grouped
          ? "hop_summary_after_start"
          : "after_step_start";
  return [
    !grouped && use && t(`recipe.composition.${use}`),
    !grouped && step !== undefined && t("recipe.composition.step", { value: step }),
    time && t(`recipe.composition.${timeKey}`, { value: quantity(time) }),
    duration && t("recipe.composition.duration", { value: quantity(duration) }),
    specific_gravity &&
      t("recipe.composition.specific_gravity", { value: quantity(specific_gravity) }),
    pH && t("recipe.composition.pH", { value: quantity(pH) }),
    continuous && t("recipe.composition.continuous"),
  ]
    .filter(Boolean)
    .join(" · ");
}
function quantity(value?: { unit?: string; value?: number }) {
  if (value?.value === undefined || !value.unit) return "";
  return `${format.value(value.value)} ${quantityUnitLabel(i18n.value, value.unit)}`;
}

function labelAA(passport?: HopPassport["package"]) {
  const aa = passport?.facts.declared_aa_pct;
  return aa === undefined
    ? t("hop_passport.unknown_aa")
    : `${t("hop_passport.label_aa")} ${format.value(aa)} %`;
}

function estimate(row: Row) {
  const id = row.dose.package_id;
  if (!id) return;
  return aging.value?.packages[id] ?? row.pinned;
}
function unavailableAging(row: Row) {
  const reason = hopAgingReason(estimate(row)?.unavailable_reason);
  return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
}
function rawMaterialDetails(passport: HopPassport["package"]) {
  const { growing_origin, harvest_year, retail_repacked } = passport.facts;
  return [
    growing_origin?.place,
    harvest_year?.value !== undefined && String(harvest_year.value),
    retail_repacked &&
      `${t("hop_passport.retail")} ${civilDate(retail_repacked.value, retail_repacked.precision)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
const packageNumbers = shallowRef<PassportNumbers>(new Map());
const pinnedGroups = computed(() => {
  const groups = new Map<string, string[]>();
  for (const { passport } of Object.values(reviewedPackages.value ?? {})) {
    const key = passportDisplayKey(passport.facts);
    const group = groups.get(key) ?? [];
    group.push(passport.id);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.sort();
  return groups;
});
function packageLabel(passport: HopPassport["package"]) {
  const key = passportDisplayKey(passport.facts);
  const entry = packageNumbers.value.get(passport.id);
  if (entry?.key === key) return `№${entry.number}`;
  const group = pinnedGroups.value.get(key);
  if (!group || group.length < 2) return;
  const index = group.indexOf(passport.id);
  if (index >= 0) return t("hop_plan.editor_local_package", { number: index + 1 });
}
function pinFacts(snapshot: PackageSnapshot) {
  const { passport } = snapshot;
  const { purchased } = passport.facts;
  return [
    passport.facts.name,
    labelAA(passport),
    rawMaterialDetails(passport),
    purchased && `${t("hop_passport.purchase")} ${civilDate(purchased.value, purchased.precision)}`,
    snapshotBasis(snapshot),
  ]
    .filter(Boolean)
    .join(" · ");
}
function editorSnapshotBasis(snapshot: PackageSnapshot) {
  const days = snapshot.aging?.period_days;
  return [
    ...snapshotBasisLines(snapshot),
    days &&
      t("hop_plan.editor_aging_days", {
        industrial: format.value(days[0]),
        retail: format.value(days[1]),
        home: format.value(days[2]),
      }),
  ].filter(Boolean);
}
function assignedAA(row: Row) {
  const snapshot = estimate(row);
  const remaining = snapshot?.aging?.remaining_aa;
  const label = labelAA(snapshot?.passport ?? row.passport);
  return remaining == null
    ? label
    : `${label} → ${quantities.value.number(remaining * 100, "%", "hopRemainingAlpha")} %`;
}
function invalidGrams(row: Row) {
  const value = parseDecimal(row.grams);
  return value === undefined || value < 0;
}
const showCalculation = useDelayedPending(() => calculationPending.value);
</script>

<template>
  <section v-if="summary.length || saved || editing" :aria-label="t('hop_plan.title')">
    <div class="editor-heading">
      <h3 ref="editHeading" tabindex="-1">{{ t("hop_plan.title") }}</h3>
      <ha-icon-button
        v-if="writable && batch.hop_editor_rows?.length"
        v-show="!editing"
        ref="editTrigger"
        :path="pencilIcon"
        :label="t('hop_plan.edit')"
        :title="t('hop_plan.edit')"
        :disabled.prop="blocked"
        @click="open"
      />
    </div>
    <div v-show="!editing" class="hop-summary">
      <div v-if="summaryForecast !== undefined" class="summary-bitterness">
        <div>
          <div>{{ t("hop_plan.summary_forecast") }}</div>
          <strong>{{ ibuText(summaryForecast) }}</strong>
        </div>
        <div v-if="summaryTarget !== undefined">
          <div>{{ t(correction ? "hop_plan.refinement_target" : "hop_plan.summary_target") }}</div>
          <strong>{{ ibuText(summaryTarget) }}</strong>
          <small v-if="correction">{{ t("hop_plan.start_forecast") }}</small>
        </div>
      </div>
      <p v-else>{{ t(activePlan ? "hop_plan.summary_manual" : "hop_plan.summary_recipe") }}</p>
      <p v-if="knownIssues">{{ knownIssues }}</p>
      <p v-if="referenceOnly && saved">
        {{ t(batch.hop_plan_outdated ? "hop_plan.summary_outdated" : "hop_plan.reference") }}
      </p>
      <HopRangeResult
        v-if="summaryForecast !== undefined && batch.effective_hop_range"
        :range="batch.effective_hop_range"
        :markers="{ forecast: summaryForecast, target: summaryTarget }"
      />

      <div v-for="group in summaryGroups" :key="group.index" class="summary-group">
        <h4 class="summary-line">
          <span>
            {{ group.use ? t(`recipe.composition.${group.use}`) : t("hop_plan.unknown_stage") }}
            <template v-if="group.step !== undefined">
              · {{ t("recipe.composition.step", { value: group.step }) }}
            </template>
          </span>
          <span v-if="group.total !== undefined">
            {{ summaryDose({ unit: "g", value: group.total }) }}
          </span>
        </h4>
        <div v-for="row in group.rows" :key="row.index" class="summary-line">
          <div>
            <strong>{{ row.hop.name }}</strong>
            <small>{{ timing(row.hop, true) || t("hop_plan.unknown_timing") }}</small>
            <small v-if="row.snapshot">{{ snapshotAA(row.snapshot) }}</small>
            <small v-if="row.snapshot && snapshotIssue(row.snapshot)">
              {{ snapshotIssue(row.snapshot) }}
            </small>
          </div>
          <div>
            <strong>{{ summaryDose(row.hop.amount) }}</strong>
            <small
              v-if="
                row.original &&
                (changedDose(row.hop, row.original) || row.hop.name !== row.original.name)
              "
            >
              {{
                t("hop_plan.summary_recipe_dose", {
                  dose:
                    row.hop.name === row.original.name
                      ? summaryDose(row.original.amount)
                      : `${row.original.name} · ${summaryDose(row.original.amount)}`,
                })
              }}
            </small>
          </div>
        </div>
      </div>

      <ha-expansion-panel
        v-if="summaryBasis || activeSnapshots.length || (referenceOnly && saved)"
        :header="t('hop_plan.basis')"
      >
        <p v-if="summaryBasis">
          {{ summaryBasis.model_version }} · {{ t("hop_plan.beer_age_assumption") }}
        </p>
        <p v-if="batch.effective_hop_range">{{ t("hop_plan.saved_range_basis") }}</p>
        <p v-for="{ index, hop, snapshot } in activeSnapshots" :key="index">
          <strong>{{ hop.name }}</strong>
          <template v-if="timing(hop)"> · {{ timing(hop) }}</template>
          · {{ snapshotBasis(snapshot) }}
        </p>
        <template v-if="referenceOnly && saved">
          <h4>{{ t("hop_plan.reference_details") }}</h4>
          <p v-if="saved.forecast">
            {{ t("hop_plan.saved_forecast") }} · {{ ibuText(saved.forecast.baseline_ibu) }} ·
            {{ saved.forecast.model_version }}
          </p>
          <HopRangeResult v-if="saved.forecast?.range" :range="saved.forecast.range" />
          <p v-if="saved.forecast?.range">{{ t("hop_plan.saved_range_basis") }}</p>
          <p
            v-for="{ dose, timing: pinnedTiming, snapshot } in referenceRows"
            :key="dose.recipe_addition_index"
            class="reference-addition"
          >
            <strong>{{ dose.variety }}</strong>
            <template v-if="pinnedTiming"> · {{ pinnedTiming }}</template>
            <template v-if="dose.unsupported_amount">
              · {{ quantity(dose.unsupported_amount) }}</template
            >
            <template v-else-if="dose.grams !== undefined">
              · {{ summaryDose({ unit: "g", value: dose.grams }) }}
            </template>
            <template v-if="snapshot">
              <template v-if="snapshot.passport.facts.name !== dose.variety">
                · {{ snapshot.passport.facts.name }}
              </template>
              · {{ snapshotAA(snapshot) }} · {{ snapshotBasis(snapshot) }}
            </template>
          </p>
        </template>
      </ha-expansion-panel>
    </div>

    <div v-if="rows" class="editor">
      <div v-show="!picker" class="rows">
        <div class="editor-additions">
          <div v-for="group in editorGroups" :key="group.entries[0]!.index" class="editor-group">
            <h4>
              {{ group.use ? t(`recipe.composition.${group.use}`) : t("hop_plan.unknown_stage") }}
              <template v-if="group.step !== undefined">
                · {{ t("recipe.composition.step", { value: group.step }) }}
              </template>
            </h4>
            <div
              v-for="{ row, index } in group.entries"
              :key="row.dose.recipe_addition_index"
              class="dose"
            >
              <header class="original">
                <strong>{{ row.source.original.name }}</strong>
                <small>
                  {{ timing(row.source.original, true) || t("hop_plan.unknown_timing") }} ·
                  {{
                    t("hop_plan.summary_recipe_dose", {
                      dose: summaryDose(row.source.original.amount),
                    })
                  }}
                </small>
              </header>
              <div class="dose-fields">
                <div v-if="row.passport" class="package">
                  <strong v-if="row.dose.variety !== row.source.original.name" class="package-name">
                    {{ row.dose.variety }}
                  </strong>
                  <small>
                    {{ assignedAA(row) }}
                    <template v-if="packageLabel(row.passport)">
                      · {{ packageLabel(row.passport) }}
                    </template>
                    <template v-if="row.passport.facts.purchased">
                      · {{ t("hop_passport.purchase") }}
                      {{
                        civilDate(
                          row.passport.facts.purchased.value,
                          row.passport.facts.purchased.precision,
                        )
                      }}
                    </template>
                  </small>
                  <small v-if="rawMaterialDetails(row.passport)">{{
                    rawMaterialDetails(row.passport)
                  }}</small>
                  <small v-if="!estimate(row)">{{ t("hop_plan.editor_not_evaluated") }}</small>
                  <small v-else-if="!estimate(row)?.aging">{{ unavailableAging(row) }}</small>
                </div>
                <div v-else class="variety-field">
                  <ha-input
                    type="text"
                    appearance="material"
                    :label.prop="t('hop_plan.variety')"
                    v-bind="{ 'accessible-label': t('hop_plan.variety') }"
                    :value.prop="row.dose.variety"
                    :invalid.prop="!row.dose.variety.trim()"
                    :required.prop="true"
                    :disabled.prop="draftLocked"
                    @input="row.dose.variety = ($event.currentTarget as HTMLInputElement).value"
                  />
                  <small v-if="!row.dose.variety.trim()" role="alert">
                    {{ t("hop_plan.editor_variety_error") }}
                  </small>
                </div>
                <DecimalInput
                  v-if="!row.dose.unsupported_amount"
                  :value="row.grams"
                  :label="t('hop_plan.grams')"
                  :unit="quantityUnitLabel(i18n, 'g')"
                  :disabled="draftLocked"
                  :error="invalidGrams(row) ? t('hop_plan.editor_dose_error') : undefined"
                  appearance="material"
                  upgrade-ha-input
                  @input="row.grams = $event"
                />
                <div v-else>
                  <strong>{{ quantity(row.dose.unsupported_amount) }}</strong>
                  <small>{{ t("hop_plan.editor_nonmass") }}</small>
                </div>
              </div>
              <div class="actions dose-actions">
                <div class="actions assignment">
                  <small v-if="!row.passport">{{ t("hop_plan.editor_no_package") }}</small>
                  <ha-button
                    type="button"
                    appearance="plain"
                    :disabled.prop="blocked"
                    @click="picker = { index, returnTo: $event.currentTarget as HTMLElement }"
                  >
                    {{
                      t(
                        row.passport
                          ? "hop_plan.editor_replace_package"
                          : "hop_plan.choose_package",
                      )
                    }}
                  </ha-button>
                </div>
                <ha-checkbox
                  v-if="row.source.correctable"
                  class="correction"
                  :checked.prop="row.dose.in_correction_group"
                  :disabled.prop="draftLocked"
                  @change="
                    row.dose.in_correction_group = (
                      $event.currentTarget as HTMLInputElement
                    ).checked
                  "
                >
                  {{ t("hop_plan.correction") }}
                </ha-checkbox>
              </div>
              <p
                v-if="
                  conflictedPackage &&
                  conflictedPackage === row.dose.package_id &&
                  rows.findIndex((entry) => entry.dose.package_id === conflictedPackage) === index
                "
                role="alert"
              >
                {{ t("hop_plan.passport_changed") }}
              </p>
              <div
                v-if="
                  pinnedAssignmentChanged(row) &&
                  rows.findIndex((entry) => entry.dose.package_id === row.dose.package_id) === index
                "
                class="package pin-conflict"
              >
                <small role="alert">{{
                  t(currentPin(row) ? "hop_plan.pin_changed" : "hop_plan.passport_changed")
                }}</small>
                <template v-if="currentPin(row)">
                  <small v-if="row.pinned" class="previous-pin">{{ pinFacts(row.pinned) }}</small>
                  <small class="current-pin">{{ pinFacts(currentPin(row)!) }}</small>
                  <ha-button
                    type="button"
                    appearance="outlined"
                    :disabled.prop="blocked || Boolean(basisChanged)"
                    @click="confirmPin(row)"
                  >
                    {{ t("hop_plan.confirm_pin") }}
                  </ha-button>
                </template>
              </div>
            </div>
          </div>
          <div v-if="rows.some((row) => row.passport)" class="actions">
            <ha-button
              type="button"
              appearance="plain"
              :disabled.prop="
                blocked ||
                Boolean(conflictedPackage) ||
                assignmentChanged ||
                !additions ||
                Boolean(basisChanged) ||
                !rows.some((row) => row.passport)
              "
              :loading.prop="showOperation && busyOperation === 'refresh'"
              @click="submit(true)"
              >{{ t("hop_plan.refresh") }}</ha-button
            >
            <small v-if="refreshError" role="alert">{{
              t("hop_plan.editor_refresh_failed")
            }}</small>
            <small v-if="evaluationDates.size > 1">{{ t("hop_plan.editor_dates_differ") }}</small>
            <small v-else-if="commonEvaluationDate">
              {{ t("hop_plan.estimated_on", { date: civilDate(commonEvaluationDate) }) }}
            </small>
          </div>
          <small v-if="rows.some((row) => row.source.correctable)">
            {{ t("hop_plan.correction_hint") }}
          </small>
          <div class="actions">
            <ha-button
              type="button"
              appearance="outlined"
              :disabled.prop="blocked || Boolean(calculationPending) || !calculationRequest"
              :loading.prop="showCalculation && calculationPending === 'search'"
              @click="calculate(true)"
              >{{ t("hop_plan.search") }}</ha-button
            >
          </div>
        </div>
        <div class="calculation" :aria-busy="previewUpdating || Boolean(calculationPending)">
          <h4 ref="resultHeading" tabindex="-1">{{ t("hop_plan.editor_bitterness") }}</h4>
          <div class="actions">
            <ha-button
              type="button"
              appearance="outlined"
              :disabled.prop="blocked || Boolean(calculationPending) || !calculationRequest"
              :loading.prop="showCalculation && calculationPending === 'range'"
              @click="calculate(false, true)"
              >{{ t("hop_plan.range_action") }}</ha-button
            >
          </div>
          <p v-if="calculationStale" role="status">{{ t("hop_plan.expired") }}</p>
          <p v-if="calculationError" role="status">{{ t(`hop_plan.${calculationError}`) }}</p>
          <p v-if="previewUpdating" role="status">
            {{ basisPresented ? t("hop_plan.reference") : "—" }}
          </p>
          <p v-else-if="!calculation && !additions && !blocked" role="status">
            {{ t("hop_plan.preview_invalid") }}
          </p>
          <div v-if="calculation" class="bitterness">
            <div>
              <span>{{ t("hop_plan.target") }}</span>
              <strong>{{ forecastText(calculation.target) }}</strong>
            </div>
            <div>
              <span>{{ t("hop_plan.current_comparison") }}</span>
              <strong>{{ forecastText(calculation.current) }}</strong>
            </div>
            <small v-if="calculation.scenario_ranges?.current.bounds" class="current-range">
              {{ rangeText(calculation.scenario_ranges.current) }}
            </small>
          </div>
          <p v-if="authorIbu?.value !== undefined">
            {{ t("hop_plan.author") }} · {{ quantity(authorIbu) }}
          </p>
          <template v-if="calculation">
            <p v-for="reason in missingDetails" :key="reason">{{ reason }}</p>
            <p v-for="reason in agingDetails" :key="reason">{{ reason }}</p>
            <p
              v-for="reason in forecastReasons.filter(
                (reason) =>
                  reason !== 'missing_input' || (!missingDetails.length && !agingDetails.length),
              )"
              :key="reason"
            >
              {{ t(`hop_plan.${reason}`) }}
            </p>

            <p v-for="status in suppressedSearchStatuses" :key="status">
              {{ t("hop_plan.search_status", { status: t(`hop_plan.${status}`) ?? status }) }}
            </p>
            <p v-if="calculation.scenario_ranges && !calculation.scenario_ranges.current.bounds">
              {{ t("hop_plan.current_range_unavailable") }}
            </p>
            <p
              v-if="
                searchResult &&
                !calculationError &&
                !alternatives.length &&
                !suppressedSearchStatuses.length
              "
            >
              {{
                t(
                  searchConfirmed
                    ? "hop_plan.doses_already_match"
                    : !hasCorrectionGroup &&
                        calculation.target.status === "available" &&
                        calculation.current.status === "available"
                      ? "hop_plan.no_correction_group"
                      : "hop_plan.alternatives_unavailable",
                )
              }}
            </p>
            <div
              v-if="
                alternatives.length ||
                originalRange ||
                (calculation.original.ibu_42 !== undefined &&
                  calculation.original.ibu_42 !== calculation.current.ibu_42)
              "
              class="forecasts"
            >
              <h5>{{ t("hop_plan.compare_forecasts") }}</h5>
              <section
                v-if="
                  originalRange ||
                  (calculation.original.ibu_42 !== undefined &&
                    calculation.original.ibu_42 !== calculation.current.ibu_42)
                "
              >
                <p class="forecast-line">
                  <span>{{ t("hop_plan.original_comparison") }}</span>
                  <strong v-if="calculation.original.ibu_42 !== undefined">
                    {{ forecastText(calculation.original) }}
                  </strong>
                </p>
                <p v-if="originalRange">{{ rangeText(originalRange) }}</p>
              </section>
              <template v-for="kind in alternatives" :key="kind">
                <section v-if="calculation[kind]">
                  <p class="forecast-line">
                    <strong>
                      {{ t(`hop_plan.${kind}`) }}
                      <template v-if="!proposed(calculation[kind])">
                        · {{ t("hop_plan.fallback_dose") }}
                      </template>
                    </strong>
                    <strong
                      v-if="kind === 'aged' && calculation.aged?.forecast.ibu_42 !== undefined"
                    >
                      {{ forecastText(calculation.aged.forecast) }}
                    </strong>
                  </p>
                  <p
                    v-if="
                      kind === 'aged' &&
                      calculation.direction === 'neutral' &&
                      calculation.label &&
                      applicable('label', calculation.label)
                    "
                  >
                    {{ t("hop_plan.neutral") }}
                  </p>
                  <template v-else>
                    <p>
                      {{
                        t("hop_plan.search_status", {
                          status:
                            t(`hop_plan.${calculation[kind].status}`) ?? calculation[kind].status,
                        })
                      }}
                    </p>
                    <p v-if="calculation[kind].improved_at_limit">
                      {{ t("hop_plan.capped_improvement") }}
                    </p>
                    <p v-if="kind === 'aged'">
                      {{ t(`hop_plan.aging_${agingDirection}`) }}
                    </p>
                  </template>
                  <p
                    v-if="
                      kind === 'label' && calculation.label?.scenario_forecast.ibu_42 !== undefined
                    "
                    class="forecast-line"
                  >
                    <span>{{ t("hop_plan.conditional") }}</span>
                    <strong>{{ forecastText(calculation.label.scenario_forecast) }}</strong>
                  </p>
                  <p v-if="calculation.scenario_ranges?.[kind]?.bounds">
                    {{ rangeText(calculation.scenario_ranges[kind], kind === "label") }}
                  </p>
                  <p
                    v-if="kind === 'label' && calculation.label?.forecast.ibu_42 !== undefined"
                    class="forecast-line"
                  >
                    <span>{{ t("hop_plan.real_forecast") }}</span>
                    <strong>{{ forecastText(calculation.label.forecast) }}</strong>
                  </p>
                </section>
              </template>
            </div>
          </template>
          <h5 v-if="dosesChanged || doseKinds.length > 2">{{ t("hop_plan.compare_doses") }}</h5>
          <table
            v-if="dosesChanged || doseKinds.length > 2"
            class="dose-comparison"
            role="table"
            :aria-label="t('hop_plan.compare_doses')"
          >
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">{{ t("hop_plan.addition") }}</th>
                <th v-for="kind in doseKinds" :key="kind" scope="col" role="columnheader">
                  {{ t(`hop_plan.${kind}`) }}
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              <tr v-for="(row, index) in rows" :key="row.dose.recipe_addition_index" role="row">
                <th scope="row" role="rowheader">
                  <span>{{ row.source.original.name }}</span>
                  <span v-if="row.dose.variety !== row.source.original.name">
                    → {{ row.dose.variety }}</span
                  >
                  <small>{{ timing(row.source.original) }}</small>
                  <small v-if="!row.dose.in_correction_group">{{
                    t("hop_plan.outside_group")
                  }}</small>
                </th>
                <td v-for="kind in doseKinds" :key="kind" :class="kind" role="cell">
                  <span class="dose-label" aria-hidden="true">{{ t(`hop_plan.${kind}`) }}</span>
                  <span>
                    {{ doseText(row, index, kind) }}
                    <small
                      v-if="
                        (kind === 'label' || kind === 'aged') &&
                        calculation?.[kind] &&
                        !proposed(calculation[kind]) &&
                        calculation[kind].grams[index] != null
                      "
                    >
                      {{ t("hop_plan.fallback_dose") }}
                    </small>
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
          <div ref="comparisonActions" class="actions comparison-actions">
            <template v-for="kind in alternatives" :key="kind">
              <ha-button
                v-if="calculation?.[kind] && applicable(kind, calculation[kind])"
                type="button"
                appearance="outlined"
                :disabled.prop="blocked"
                @click="applyColumn(kind)"
                >{{ t(`hop_plan.apply_${kind}`) }}</ha-button
              >
            </template>
          </div>
          <ha-expansion-panel
            v-if="basisPresented || estimatedRows.length"
            v-show="basisVisible"
            ref="basisPanel"
            :header="t('hop_plan.basis')"
          >
            <section
              v-for="{ row, snapshot } in estimatedRows"
              :key="row.dose.recipe_addition_index"
              class="addition-basis"
            >
              <h5>
                {{ row.dose.variety
                }}<template v-if="packageLabel(snapshot.passport)">
                  · {{ packageLabel(snapshot.passport) }}</template
                >
                · {{ timing(row.source.original) }}
              </h5>
              <ul>
                <li v-for="(line, index) in editorSnapshotBasis(snapshot)" :key="index">
                  {{ line }}
                </li>
              </ul>
            </section>
            <template v-if="calculation">
              <p>
                {{ t("hop_plan.editor_smph") }} · {{ calculation.model }} ·
                {{ t("hop_plan.beer_age_assumption") }}
              </p>
              <p v-for="{ coverage, labels } in rangeDetails" :key="coverage">
                {{ labels.join(" / ") }} · {{ coverage }}
              </p>
              <p v-if="calculation.scenario_ranges">{{ t("hop_plan.range_explanation") }}</p>
              <p v-if="calculation.post_boil_l !== undefined">
                {{ t("hop_plan.kettle_volume") }} ·
                {{
                  quantities.quantity(
                    { unit: "l", value: calculation.post_boil_l },
                    "hopCalculation",
                  )
                }}
              </p>
              <p v-if="calculation.post_boil_l !== undefined && conditions">
                <template v-if="conditions.expected_kettle_residual_volume === undefined">
                  {{ t("hop_plan.residual_unknown") }}
                </template>
                <template v-else>
                  {{ t("hop_plan.residual_included") }} ·
                  {{
                    quantities.quantity(
                      { unit: "l", value: conditions.expected_kettle_residual_volume },
                      "hopCalculation",
                    )
                  }}
                </template>
              </p>
              <p v-if="calculation.evaporation_l !== undefined">
                {{ t("hop_plan.evaporation") }} ·
                {{
                  quantities.quantity(
                    { unit: "l", value: calculation.evaporation_l },
                    "hopCalculation",
                  )
                }}
              </p>
              <p
                v-if="
                  conditions?.chiller_type === 'counterflow' || conditions?.chiller_type === 'plate'
                "
              >
                {{ t("hop_plan.one_pass_cooling") }}
              </p>
              <p v-if="calculation.dry_sugar_basis">{{ t("hop_plan.dry_sugar_basis") }}</p>
              <p v-if="usesPelletAssumption">{{ t("hop_plan.pellet_assumption") }}</p>
              <p v-if="calculation.limit_grams != null">
                {{ t("hop_plan.dose_limit") }} ·
                {{
                  quantities.quantity(
                    { unit: "g", value: calculation.limit_grams },
                    "hopCalculation",
                  )
                }}
              </p>
              <p v-if="rows.some((row) => !estimate(row)?.aging)">
                {{ t("hop_plan.unknown_factor") }}
              </p>
            </template>
          </ha-expansion-panel>
        </div>
        <div class="actions">
          <ha-button
            ref="saveButton"
            type="button"
            appearance="filled"
            variant="brand"
            :disabled.prop="
              blocked ||
              Boolean(calculationPending && calculation?.confirmation_id) ||
              Boolean(conflictedPackage) ||
              assignmentChanged ||
              !additions ||
              Boolean(basisChanged)
            "
            :loading.prop="showOperation && busyOperation === 'save'"
            @click="submit(false)"
            >{{ t("ui.actions.save") }}</ha-button
          >
          <ha-button
            type="button"
            ref="cancelButton"
            appearance="plain"
            :disabled.prop="pending || Boolean(attempted)"
            @click="close()"
            >{{ t("ui.actions.cancel") }}</ha-button
          >
        </div>
      </div>
      <HopPassportPicker
        v-if="picker && hass"
        ref="passportPicker"
        :hass="hass"
        :context-key="`${batch.batch.id}:${picker.index}`"
        :selected-id="rows[picker.index]?.dose.package_id"
        :writable="!blocked"
        @close="closePicker"
        @select="selectPackage"
        @numbers="packageNumbers = $event"
      />
    </div>
    <Teleport :to="recoveryTarget ?? 'body'" :disabled="!recoveryTarget">
      <div
        v-if="
          (attempted && (busyOperation !== 'save' || !editing)) ||
          (readConflict && session.reloadRequired.value)
        "
        role="alert"
        class="actions recovery"
        :aria-busy="busyOperation === 'recheck'"
      >
        {{ t(attempted ? "hop_plan.editor_save_uncertain" : "hop_plan.editor_read_conflict") }}
        <ha-button
          ref="recoveryButton"
          type="button"
          appearance="plain"
          :disabled.prop="!canRecheck"
          @pointerdown="restoreRecoveryFocus = true"
          :loading.prop="showOperation && busyOperation === 'recheck'"
          @click="recheck"
        >
          {{ t(attempted ? "hop_plan.editor_check_save" : "hop_plan.editor_check_batch") }}
        </ha-button>
        <small v-if="recheckFailed">{{ t("hop_plan.editor_recheck_failed") }}</small>
      </div>
      <p v-else-if="recoveryOutcome" role="status">{{ t(`hop_plan.${recoveryOutcome}`) }}</p>
    </Teleport>
    <p v-if="editing && status === 'rejected'" role="alert">
      {{ t("ui.planning.technology_failed") }}
    </p>
    <div
      v-if="editing && !attempted && !readConflict && (basisChanged || status === 'conflict')"
      ref="conflictMessage"
      tabindex="-1"
      role="alert"
    >
      {{ t(canReview ? "hop_plan.changed" : "hop_plan.reopen") }}
      <ha-button
        v-if="canReview"
        ref="reviewButton"
        type="button"
        appearance="plain"
        :disabled.prop="blocked"
        @click="reviewChanges"
      >
        {{ t("hop_plan.review") }}
      </ha-button>
    </div>
  </section>
</template>

<style scoped>
section {
  min-inline-size: 0;
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.editor-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  --ha-icon-button-size: 44px;
}
.editor-heading ha-icon-button {
  flex-shrink: 0;
}
.rows,
.editor-additions,
.package,
.dose {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-2, 8px);
  min-inline-size: 0;
}
.hop-summary,
.summary-group {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.hop-summary > p,
.summary-line {
  margin: 0;
}
.summary-line,
.summary-bitterness {
  display: grid;
  gap: var(--ha-space-2, 8px);
  grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
}
.summary-line > :last-child:not(:first-child) {
  text-align: end;
}
.hop-summary small {
  display: block;
}
.summary-bitterness strong {
  display: block;
  font-size: var(--ha-font-size-xl, 20px);
}
.summary-group h4 {
  font-size: inherit;
}
.dose {
  padding-block: var(--ha-space-2, 8px);
  border-block-end: 1px solid var(--divider-color);
}
.editor-group h4,
.dose p {
  margin: 0;
}
.editor-group h4,
.dose small {
  color: var(--secondary-text-color);
}
.dose small {
  display: block;
}
.dose-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-2, 8px);
  align-items: start;
}
.variety-field,
.variety-field ha-input {
  min-inline-size: 0;
  inline-size: 100%;
}
@container (min-width: 34rem) {
  .dose {
    grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
  }
  .dose > :not(.original, .dose-fields) {
    grid-column: 1 / -1;
  }
}
@container (min-width: 17rem) {
  .dose-fields {
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  }
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-2, 8px);
}
ha-checkbox.correction::part(base) {
  min-block-size: 44px;
}
ha-checkbox.correction::part(label) {
  overflow-wrap: anywhere;
  white-space: normal;
}
.calculation {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.calculation :is(h4, h5, p) {
  margin: 0;
}
.calculation h5 {
  font-size: inherit;
}
.bitterness,
.forecast-line {
  display: grid;
  gap: var(--ha-space-2, 8px);
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.bitterness :is(strong, small) {
  display: block;
}
.addition-basis {
  overflow-wrap: anywhere;
}
.current-range {
  grid-column: 1 / -1;
}
.bitterness strong {
  font-size: var(--ha-font-size-l, 16px);
}
.forecasts {
  display: grid;
  gap: var(--ha-space-2, 8px);
  padding-block: var(--ha-space-2, 8px);
  border-block: 1px solid var(--divider-color);
}
.forecasts section {
  container-type: normal;
}
.forecast-line > :last-child:not(:first-child) {
  text-align: end;
}
.dose-comparison {
  inline-size: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}
.dose-comparison :is(th, td) {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  vertical-align: top;
}
.dose-comparison tbody tr {
  border-block-start: 1px solid var(--divider-color);
}
.dose-comparison small {
  display: block;
}
.dose-comparison small,
.dose-label {
  color: var(--secondary-text-color);
  font-weight: normal;
}
.dose-comparison .current_dose {
  font-weight: bold;
}
.dose-label,
.comparison-actions:empty {
  display: none;
}
@container (width < 34rem) {
  .dose-comparison,
  .dose-comparison tbody {
    display: block;
  }
  .dose-comparison thead {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .dose-comparison tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }
  .dose-comparison th {
    grid-column: 1 / -1;
  }
  .dose-comparison td {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 40%);
    column-gap: var(--ha-space-2, 8px);
  }
  .dose-comparison td > :last-child {
    text-align: end;
    overflow-wrap: anywhere;
  }
  .dose-label {
    display: inline;
  }
}
</style>
