<script setup lang="ts">
import { useDelayedPending } from "../../../../shared/components/use-delayed-pending";
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";
import type { HopWriteRef } from "./hop-write-receipt";
import HopRangeResult from "../../hop-range-result.vue";
import BatchHopSummary from "./batch-hop-summary.vue";
import { useHopPlanFormat } from "./use-hop-plan-format";
import { useHopDraft, type Row } from "./use-hop-draft";
import { useHopWrite } from "./use-hop-write";
import { useHopCalculation } from "./use-hop-calculation";
import HopPassportPicker from "../../../hops/hop-passport-picker.vue";
import {
  hopAgingReason,
  passportNameNumbers,
  type PassportNumbers,
  samePassportValue,
  type HopPassport,
} from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { massInGrams, quantityUnitLabel } from "../../../../shared/formatting/quantity-format";
import { restoreDeletionFocus } from "../../../../shared/ha/ha-confirm-deletion";
import { pencilIcon } from "../../../../shared/components/pencil-icon";
import DecimalInput from "../../../../shared/forms/decimal-input.vue";
import { parseDecimal } from "../../../../shared/forms/form-values";
import type { HomeAssistant } from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"]["result"];
type ScenarioRange = NonNullable<Calculation["scenario_ranges"]>["current"];
type Column = NonNullable<Calculation["label"]>;
type Plan = Calculation["draft"];
type PackageSnapshot = Plan["packages"][string];
type EditorRow = NonNullable<Batch["hop_editor_rows"]>[number];
const props = defineProps<{
  batch: Batch;
  session: ReturnType<typeof useBatchSession>;
  editable: boolean;
  pending: boolean;
  hopWrite: { receipt: HopWriteRef };
  recoveryTarget?: HTMLElement | null;
}>();
const emit = defineEmits<{ focusRecoveryReturn: [] }>();
const { hass, i18n, onlineContext } = useRecipeScreenUi();
const {
  t,
  format,
  editableGrams,
  quantities,
  summaryDose,
  passportBasis,
  snapshotBasisLines,
  snapshotBasis,
  ibuText,
  timing,
  quantity,
} = useHopPlanFormat();

const {
  rows,
  base,
  editorGroups,
  editing,
  additions,
  loadDraft,
  closeDraft,
  reviewAgainst,
  markPassportConflict,
  applyGrams,
  conflictedPackage,
  assignmentChanged,
  currentPin,
  pinnedAssignmentChanged,
  assignPackage,
  confirmPin: confirmDraftPin,
  packageRevisions,
} = useHopDraft();
const picker = shallowRef<{ index: number; returnTo: HTMLElement }>();
const passportPicker = useTemplateRef<InstanceType<typeof HopPassportPicker>>("passportPicker");
const editButton = shallowRef<HTMLElement>();
const editHeading = useTemplateRef<HTMLElement>("editHeading");
const restoreEditFocus = ref(false);
const {
  attempted,
  writable,
  draftLocked,
  blocked,
  status,
  unresolved,
  readConflict,
  busyOperation,
  canRecheck,
  recheckFailed,
  recoveryOutcome,
  requireReadback,
  acceptBatchRead: settleBatchRead,
  recheck: recheckWrite,
  submit: submitWrite,
  clearStatus,
  startDraft,
  preserveReceiptOnUserChange,
} = useHopWrite(props, editing, close, markPassportConflict);
const showOperation = useDelayedPending(() => busyOperation.value);
const summary = computed(() => {
  const recipe =
    props.batch.effective_recipe ??
    ("recipe" in props.batch.batch.brew ? props.batch.batch.brew.recipe : undefined);
  return recipe?.beerjson.ingredients.hop_additions ?? [];
});
const saved = computed(() => props.batch.batch.hop_plan);
const editTrigger = useTemplateRef<HTMLElement>("editTrigger");
const recoveryNotice = useTemplateRef<HTMLElement>("recoveryNotice");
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
    preserveReceiptOnUserChange();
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
function open(event: Event) {
  if (blocked.value || !props.batch.hop_editor_rows?.length) return;
  startDraft();
  restoreEditFocus.value = false;
  editButton.value = event.currentTarget as HTMLElement;
  loadDraft(props.batch, format.value);
  void nextTick(() => editHeading.value?.focus({ preventScroll: true }));
}
function close(focus = true) {
  closeDraft();
  basisPresented.value = false;
  picker.value = undefined;
  clearStatus();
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
function focusRecoveryOwner() {
  const recovery = unresolved.value
    ? canRecheck.value
      ? recoveryButton.value
      : recoveryNotice.value
    : undefined;
  const target = recovery ?? (editing.value ? editHeading.value : undefined);
  target?.focus();
  return Boolean(target);
}
defineExpose({ back, editing, unresolved, acceptBatchRead, focusRecoveryOwner });

function closePicker() {
  const target = picker.value?.returnTo;
  picker.value = undefined;
  if (target) void nextTick(() => restoreDeletionFocus(target, () => !picker.value));
}
function selectPackage(passport: HopPassport | null) {
  if (!picker.value || blocked.value) return;
  assignPackage(picker.value.index, passport);
  closePicker();
}

function confirmPin(row: Row) {
  if (!blocked.value && !basisChanged.value) confirmDraftPin(row);
}

const resultHeading = useTemplateRef<HTMLElement>("resultHeading");
const basisPanel = useTemplateRef<HTMLElement>("basisPanel");
const comparisonActions = useTemplateRef<HTMLElement>("comparisonActions");
const calculationRequest = computed(() => {
  const snapshot = base.value;
  if (
    !editing.value ||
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
    package_revisions: packageRevisions.value,
  };
});
const {
  calculation,
  calculationError,
  calculationStale,
  searchResult,
  recommendation,
  previewScheduled,
  calculationPending,
  calculate,
  currentRange,
  rangePending,
  rangeError,
  rangeInterrupted,
  calculateRange,
  canCalculateRange,
  saveWaitingForPreview,
  beginWrite,
  rejectConfirmation,
} = useHopCalculation(props.session, base, calculationRequest, blocked, attempted, requireReadback);
const basisPresented = ref(false);
// Keep the panel's own disclosure and keyboard focus while its facts are replaced.
watch(
  calculation,
  (result) => {
    if (result) basisPresented.value = true;
  },
  { flush: "sync" },
);
watch(
  () => props.batch.batch.id,
  () => close(false),
  { flush: "sync" },
);

const previewUpdating = computed(
  () =>
    calculationPending.value === "preview" || (!calculationPending.value && previewScheduled.value),
);
const assignedRows = computed(() =>
  (rows.value ?? []).flatMap((row) =>
    row.passport ? [{ row, passport: row.passport, snapshot: estimate(row) }] : [],
  ),
);
const evaluationDates = computed(
  () =>
    new Set(
      assignedRows.value.flatMap(({ snapshot }) => (snapshot ? [snapshot.evaluated_on] : [])),
    ),
);
const basisVisible = computed(() =>
  Boolean(
    calculation.value ||
    (basisPresented.value && previewUpdating.value) ||
    assignedRows.value.length ||
    rows.value?.some((row) => row.source.correctable),
  ),
);
watch([calculation, basisVisible, recommendation], () => {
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

const authorIbu = computed(() => calculation.value?.draft.author_ibu?.value);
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

const canApplyRecommendation = computed(() => {
  const proposal = recommendation.value;
  const grams = proposal?.grams;
  return Boolean(
    grams &&
    proposal.status !== "unchanged" &&
    proposal.status !== "unavailable" &&
    grams.length === rows.value?.length &&
    rows.value.every((row, index) => row.dose.unsupported_amount || grams[index] != null),
  );
});

const recommendationChanges = computed(
  () =>
    rows.value?.flatMap((row, index) => {
      const grams = recommendation.value?.grams?.[index];
      const current = parseDecimal(row.grams);
      if (
        row.dose.unsupported_amount ||
        grams == null ||
        current === undefined ||
        grams === current
      )
        return [];
      return [
        {
          index: row.dose.recipe_addition_index,
          name: row.dose.variety,
          timing: timing(row.source.original),
          before: quantities.value.quantity({ unit: "g", value: current }, "ingredientDose"),
          after: quantities.value.quantity({ unit: "g", value: grams }, "ingredientDose"),
        },
      ];
    }) ?? [],
);

function applyRecommendation() {
  const grams = recommendation.value?.grams;
  if (!grams || !canApplyRecommendation.value || blocked.value || calculationPending.value) return;
  resultHeading.value?.focus({ preventScroll: true });
  applyGrams(grams, format.value);
}

function retryRange() {
  resultHeading.value?.focus({ preventScroll: true });
  void calculateRange();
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
const previewRangeDiagnostic = computed(() =>
  calculation.value?.confirmation_id ? undefined : calculation.value?.scenario_ranges?.current,
);
const displayedRange = computed(() => currentRange.value?.current ?? previewRangeDiagnostic.value);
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

function rangeText(range: ScenarioRange, labelOnly = false) {
  const { bounds, coverage, reason } = range;
  const value = bounds
    ? quantities.value.hopForecastRange(bounds.lower_ibu, bounds.upper_ibu)
    : (t("hop_plan.range_unavailable") ?? "");
  const [covered, total] = coverage?.split("/") ?? [];
  const full = bounds && covered !== undefined && covered === total && Number(total) > 0;
  const label = t(labelOnly ? "hop_plan.range_label_result" : "hop_plan.range_result", {
    value,
    coverage: full ? "" : ` · ${coverage ?? "0/?"}`,
  });
  return [label, !full && t("hop_plan.range_partial"), reason && t(`hop_plan.${reason}`)]
    .filter(Boolean)
    .join(" · ");
}

function acceptBatchRead(snapshot: Batch, client: HomeAssistant) {
  if (!unresolved.value) return true;
  const button = recoveryButton.value;
  const root = button?.getRootNode() as Document | ShadowRoot | undefined;
  const restoreFocus =
    root?.activeElement === button || (restoreRecoveryFocus && !root?.activeElement);
  if (!settleBatchRead(snapshot, client)) return false;
  restoreRecoveryFocus = false;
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

function recheck() {
  if (!canRecheck.value || !unresolved.value) return;
  restoreRecoveryFocus ||= recoveryButton.value?.matches(":focus-within") ?? false;
  recheckWrite();
}

function reviewChanges() {
  if (blocked.value || !canReview.value) return;
  reviewAgainst(props.batch);
  clearStatus();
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

function submit() {
  submitWrite(
    calculationRequest.value,
    calculation.value,
    currentRange.value,
    saveWaitingForPreview.value,
    beginWrite,
    rejectConfirmation,
  );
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
  return calculation.value?.draft.packages[id];
}
function unavailableAging(row: Row) {
  const reason = hopAgingReason(estimate(row)?.unavailable_reason);
  return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
}
const packageNumbers = shallowRef<PassportNumbers>(new Map());
const pinnedPackageNumbers = computed(() =>
  passportNameNumbers(
    Object.values(base.value?.batch.hop_plan?.packages ?? {}).map(({ passport }) => passport),
  ),
);
function packageLabel(passport: HopPassport["package"]) {
  const entry = packageNumbers.value.get(passport.id);
  if (entry?.name === passport.facts.name) return `№${entry.number}`;
  const pinned = pinnedPackageNumbers.value.get(passport.id);
  if (pinned?.name === passport.facts.name)
    return t("hop_plan.editor_local_package", { number: pinned.number });
}
function pinFacts(snapshot: PackageSnapshot) {
  const { passport } = snapshot;
  return [passport.facts.name, labelAA(passport), snapshotBasis(snapshot)]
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
function displayedGrams(row: Row) {
  const grams = parseDecimal(row.grams);
  return row.editedGrams || grams === undefined ? row.grams : editableGrams.value(grams);
}

function editGrams(row: Row, value: string) {
  row.editedGrams = true;
  row.grams = value;
}

function invalidGrams(row: Row) {
  const value = parseDecimal(row.grams);
  return value === undefined || value < 0;
}
const showCalculation = useDelayedPending(() => calculationPending.value);
const showRange = useDelayedPending(() => rangePending.value);
</script>

<template>
  <section v-if="summary.length || saved || editing" :aria-label="t('hop_plan.title')">
    <div class="editor-heading">
      <h3 ref="editHeading" tabindex="-1">{{ t("hop_plan.title") }}</h3>
      <ha-icon-button
        v-if="writable && batch.hop_editor_rows?.length"
        v-show="!editing"
        ref="editTrigger"
        class="hop-editor-trigger"
        :path="pencilIcon"
        :label="t('hop_plan.edit')"
        :title="t('hop_plan.edit')"
        :disabled.prop="blocked"
        @click="open"
      />
    </div>
    <BatchHopSummary v-show="!editing" :batch="batch" />

    <div v-if="rows" class="editor">
      <div
        v-show="!picker"
        class="rows calculation"
        :aria-busy="previewUpdating || Boolean(calculationPending) || rangePending"
      >
        <div class="editor-metrics">
          <h4 ref="resultHeading" class="forecast-heading" tabindex="-1">
            {{ t("hop_plan.editor_bitterness") }}
          </h4>
          <p v-if="calculationStale" role="status">{{ t("hop_plan.expired") }}</p>
          <p v-if="calculationError" role="status">{{ t(`hop_plan.${calculationError}`) }}</p>
          <p v-if="!calculation && !additions && !blocked" role="status">
            {{ t("hop_plan.preview_invalid") }}
          </p>
          <div v-if="!calculationStale" class="bitterness">
            <div>
              <span>{{ t("hop_plan.target") }}</span>
              <strong>{{ forecastText(calculation?.target) }}</strong>
            </div>
            <div>
              <span>{{ t("hop_plan.current_comparison") }}</span>
              <strong>{{ forecastText(calculation?.current) }}</strong>
            </div>
            <div v-if="displayedRange" class="current-range">
              <small>{{ rangeText(displayedRange) }}</small>
              <HopRangeResult
                v-if="displayedRange.bounds && calculation?.current.ibu_42 !== undefined"
                :range="{ ...displayedRange.bounds, coverage: displayedRange.coverage ?? '0/?' }"
                :markers="{
                  forecast: calculation.current.ibu_42,
                  target: calculation.target.ibu_42,
                }"
                track-only
              />
            </div>
          </div>
          <div class="range-action">
            <ha-spinner
              v-if="showRange"
              class="range-pending"
              :aria-label="t('hop_plan.range_pending')"
            />
            <ha-spinner
              v-else-if="previewUpdating && showCalculation"
              :aria-label="t('hop_plan.preview_updating')"
            />
            <ha-button
              v-show="
                !rangePending &&
                (rangeInterrupted || rangeError || currentRange?.current.reason === 'budget')
              "
              type="button"
              appearance="outlined"
              :disabled.prop="!canCalculateRange"
              @click="retryRange"
              >{{ t("hop_plan.range_action") }}</ha-button
            >
          </div>
          <p v-if="rangeError" class="range-error" role="status">
            {{ t(`hop_plan.range_${rangeError}`) }}
          </p>
          <p v-if="saved?.forecast && calculation?.current.ibu_42 !== saved.forecast.baseline_ibu">
            {{ t("hop_plan.saved_forecast") }} · {{ ibuText(saved.forecast.baseline_ibu) }}
          </p>
          <p v-if="authorIbu?.value !== undefined">
            {{ t("hop_plan.author") }} · {{ quantities.quantity(authorIbu, "recipeTarget") }}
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
          </template>
        </div>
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
                <small>
                  {{ timing(row.source.original, true) || t("hop_plan.unknown_timing") }} ·
                  {{
                    t("hop_plan.summary_recipe_dose", {
                      dose:
                        row.dose.variety === row.source.original.name
                          ? summaryDose(row.source.original.amount)
                          : `${row.source.original.name} · ${summaryDose(row.source.original.amount)}`,
                    })
                  }}
                </small>
              </header>
              <div class="dose-fields">
                <div v-if="row.passport" class="package">
                  <strong class="package-name">
                    {{ row.dose.variety }}
                  </strong>
                  <small>
                    {{ assignedAA(row) }}
                    <template v-if="packageLabel(row.passport)">
                      · {{ packageLabel(row.passport) }}
                    </template>
                  </small>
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
                  :value="displayedGrams(row)"
                  :label="t('hop_plan.grams')"
                  :unit="quantityUnitLabel(i18n, 'g')"
                  :disabled="draftLocked"
                  :error="invalidGrams(row) ? t('hop_plan.editor_dose_error') : undefined"
                  appearance="material"
                  upgrade-ha-input
                  @input="editGrams(row, $event)"
                />
                <div v-else>
                  <strong>{{ quantity(row.dose.unsupported_amount) }}</strong>
                  <small>{{ t("hop_plan.editor_nonmass") }}</small>
                </div>
              </div>
              <div class="actions dose-actions">
                <div class="actions assignment">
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
          <div class="actions">
            <ha-button
              type="button"
              appearance="outlined"
              :disabled.prop="blocked || Boolean(calculationPending) || !calculationRequest"
              class="hop-search"
              :loading.prop="showCalculation && calculationPending === 'search'"
              @click="calculate(true)"
              >{{ t("hop_plan.search") }}</ha-button
            >
          </div>
        </div>
        <div class="calculation-details">
          <template v-if="calculation">
            <div v-if="recommendation" ref="comparisonActions" class="recommendation">
              <p role="status">
                <strong>{{ t(`hop_plan.recommendation_${recommendation.status}`) }}</strong>
                <template v-if="recommendation.basis">
                  · {{ t(`hop_plan.${recommendation.basis}`) }}
                </template>
                <template v-if="recommendation.reason">
                  · {{ t(`hop_plan.${recommendation.reason}`) }}
                </template>
              </p>
              <p v-if="recommendation.actual_forecast" class="forecast-line">
                <span>{{ t("hop_plan.real_forecast") }}</span>
                <strong>{{
                  recommendation.actual_forecast.status !== "available"
                    ? t(`hop_plan.${recommendation.actual_forecast.status}`)
                    : forecastText(recommendation.actual_forecast)
                }}</strong>
              </p>
              <p
                v-if="
                  recommendation.status === 'conditional' &&
                  recommendation.label_forecast?.ibu_42 !== undefined
                "
                class="forecast-line"
              >
                <span>{{ t("hop_plan.conditional") }}</span>
                <strong>{{ forecastText(recommendation.label_forecast) }}</strong>
              </p>
              <p v-if="recommendation.at_limit">{{ t("hop_plan.recommendation_at_limit") }}</p>
              <p v-if="recommendation.residual_ibu !== undefined">
                {{
                  t("hop_plan.recommendation_residual", {
                    ibu: ibuText(recommendation.residual_ibu),
                  })
                }}
              </p>
              <ul v-if="recommendationChanges.length">
                <li v-for="change in recommendationChanges" :key="change.index">
                  {{ change.name }} · {{ change.timing }} · {{ change.before }} → {{ change.after }}
                </li>
              </ul>
              <ha-button
                v-if="canApplyRecommendation"
                type="button"
                appearance="outlined"
                :disabled.prop="blocked || Boolean(calculationPending)"
                @click="applyRecommendation"
                >{{ t("hop_plan.apply_recommendation") }}</ha-button
              >
            </div>
            <p v-for="status in suppressedSearchStatuses" :key="status">
              {{ t("hop_plan.search_status", { status: t(`hop_plan.${status}`) ?? status }) }}
            </p>
            <p
              v-if="
                searchResult &&
                !recommendation &&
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
          </template>
          <ha-expansion-panel
            v-if="basisVisible || basisPresented"
            v-show="basisVisible"
            ref="basisPanel"
            :header="t('hop_plan.basis')"
          >
            <template v-if="calculation">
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
                        kind === 'label' &&
                        calculation.label?.scenario_forecast.ibu_42 !== undefined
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
            <p v-if="rows.some((row) => row.source.correctable)">
              {{ t("hop_plan.correction_hint") }}
            </p>
            <p v-if="evaluationDates.size > 1">{{ t("hop_plan.editor_dates_differ") }}</p>
            <section
              v-for="{ row, passport, snapshot } in assignedRows"
              :key="row.dose.recipe_addition_index"
              class="addition-basis"
            >
              <h5>
                {{ row.dose.variety
                }}<template v-if="packageLabel(passport)"> · {{ packageLabel(passport) }}</template>
                · {{ timing(row.source.original) }}
              </h5>
              <ul v-if="snapshot">
                <li v-for="(line, index) in editorSnapshotBasis(snapshot)" :key="index">
                  {{ line }}
                </li>
              </ul>
              <p v-else-if="passportBasis(passport)">{{ passportBasis(passport) }}</p>
            </section>
            <template v-if="calculation">
              <p v-if="authorIbu?.value !== undefined">
                {{ t("hop_plan.author") }} · {{ quantities.quantity(authorIbu, "recipeTarget") }}
              </p>
              <p>
                {{ t("hop_plan.editor_smph") }} · {{ calculation.model }} ·
                {{ t("hop_plan.beer_age_assumption") }}
              </p>
              <p v-for="{ coverage, labels } in rangeDetails" :key="coverage">
                {{ labels.join(" / ") }} · {{ coverage }}
              </p>
              <p v-if="currentRange">
                {{ t("hop_plan.range_explanation") }} · {{ currentRange.current.coverage }}
              </p>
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
            type="button"
            appearance="filled"
            variant="brand"
            :disabled.prop="
              blocked ||
              saveWaitingForPreview ||
              Boolean(conflictedPackage) ||
              assignmentChanged ||
              !additions ||
              Boolean(basisChanged)
            "
            :loading.prop="showOperation && busyOperation === 'save'"
            @click="submit"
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
        :initial-name="rows[picker.index]?.dose.variety"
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
        ref="recoveryNotice"
        tabindex="-1"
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
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 11em), 1fr));
  gap: var(--ha-space-2, 8px);
  align-items: start;
}
.dose-fields:has(> .package) {
  grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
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
.recommendation {
  min-inline-size: 0;
  overflow-wrap: anywhere;
  display: grid;
  gap: var(--ha-space-2, 8px);
  justify-items: start;
}
.recommendation .forecast-line {
  inline-size: 100%;
}
.recommendation ul {
  margin: 0;
  padding-inline-start: var(--ha-space-5, 20px);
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
.bitterness > :nth-child(2) {
  text-align: end;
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
.dose-label {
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
.editor-metrics,
.calculation-details {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.forecast-heading {
  font-size: inherit;
}
.range-action {
  min-block-size: 24px;
}
.range-action ha-spinner {
  --ha-spinner-size: 24px;
}
.editor-metrics {
  padding-block-end: var(--ha-space-3, 12px);
  border-block-end: 1px solid var(--divider-color);
}
</style>
