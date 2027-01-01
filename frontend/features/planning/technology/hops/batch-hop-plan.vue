<script setup lang="ts">
import TechnologyHeadingIcon from "../technology-heading-icon.vue";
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
import { quantityUnitLabel } from "../../../../shared/formatting/quantity-format";
import { restoreDeletionFocus } from "../../../../shared/ha/ha-confirm-deletion";
import { pencilIcon } from "../../../../shared/components/pencil-icon";
import DecimalInput from "../../../../shared/forms/decimal-input.vue";
import { parseDecimal } from "../../../../shared/forms/form-values";
import type { HomeAssistant } from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"]["result"];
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
  adjustable,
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
const searchContext = computed(() =>
  JSON.stringify([
    picker.value?.index,
    rows.value?.map(({ dose, grams, passport }) => [dose.variety, grams, passport]),
  ]),
);
const canSearch = computed(() =>
  Boolean(
    !picker.value &&
    calculationRequest.value &&
    rows.value?.some((row) => adjustable(row) && row.dose.in_correction_group),
  ),
);
const {
  calculation,
  calculationError,
  searchError,
  calculationStale,
  recommendation,
  previewScheduled,
  calculationPending,
  calculate,
  currentRange,
  rangePending,
  rangeInterrupted,
  rangeError,
  calculateRange,
  canCalculateRange,
  saveWaitingForPreview,
  beginWrite,
  rejectConfirmation,
} = useHopCalculation(
  props.session,
  base,
  calculationRequest,
  blocked,
  attempted,
  requireReadback,
  searchContext,
  canSearch,
  (grams) => applyGrams(grams, format.value),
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
const retryRangeVisible = computed(
  () =>
    !rangePending.value &&
    (rangeInterrupted.value || rangeError.value || currentRange.value?.current.reason === "budget"),
);
function retryRange() {
  resultHeading.value?.focus({ preventScroll: true });
  void calculateRange();
}

const previewRangeDiagnostic = computed(() =>
  calculation.value?.confirmation_id ? undefined : calculation.value?.scenario_ranges?.current,
);
const displayedRange = computed(() => currentRange.value?.current ?? previewRangeDiagnostic.value);
const authorIbu = computed(() => calculation.value?.draft.author_ibu?.value);
const delta = computed(() => {
  const forecast = calculation.value?.current.ibu_42;
  const target = calculation.value?.target.ibu_42;
  return forecast === undefined || target === undefined ? undefined : forecast - target;
});
const reasons = computed(() => {
  const result = calculation.value;
  if (!result) return [];
  const details = result.missing_inputs?.map((reason) => t(`hop_plan.missing_${reason}`));
  if (details?.length) return details;
  const statuses = new Set([result.current.status, result.target.status]);
  statuses.delete("available");
  if (displayedRange.value?.reason && displayedRange.value.reason !== "missing_input")
    statuses.delete(displayedRange.value.reason);
  return [...statuses]
    .filter((status) => status !== "available")
    .map((status) =>
      status === "missing_input" &&
      rows.value?.some(
        (row) =>
          !row.dose.unsupported_amount &&
          !row.dose.package_id &&
          Number(parseDecimal(row.grams)) > 0,
      )
        ? t("hop_plan.missing_package")
        : t(`hop_plan.${status}`),
    );
});

function forecastText(forecast?: Calculation["current"]) {
  return forecast?.ibu_42 === undefined ? "—" : ibuText(forecast.ibu_42);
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
    calculationPending.value === "search" ? undefined : calculation.value,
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
function assignedAA(row: Row) {
  const snapshot = estimate(row);
  const remaining = snapshot?.aging?.remaining_aa;
  const label = labelAA(snapshot?.passport ?? row.passport);
  const declared = (snapshot?.passport ?? row.passport)?.facts.declared_aa_pct;
  return remaining == null || declared === undefined
    ? label
    : `${t("hop_plan.alpha_acids")} ${format.value(declared)} % → ${quantities.value.number(remaining * 100, "%", "hopRemainingAlpha")} %`;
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
      <h3 ref="editHeading" tabindex="-1" class="technology-heading">
        <TechnologyHeadingIcon kind="hop" />
        {{ t("hop_plan.title") }}
      </h3>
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
            <small v-if="delta !== undefined" class="delta">
              {{ t("hop_plan.editor_delta", { value: (delta > 0 ? "+" : "") + ibuText(delta) }) }}
            </small>
            <HopRangeResult
              v-if="displayedRange"
              class="current-range"
              :range="{
                ...displayedRange.bounds,
                coverage: displayedRange.coverage ?? '0/?',
                reason:
                  displayedRange.reason === 'missing_input' && reasons.length
                    ? undefined
                    : displayedRange.reason,
              }"
              :markers="{
                forecast: calculation?.current.ibu_42,
                target: calculation?.target.ibu_42,
              }"
            />
          </div>
          <div
            v-if="showRange || (previewUpdating && showCalculation) || retryRangeVisible"
            class="range-action"
          >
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
              v-if="retryRangeVisible"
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
          <small v-if="authorIbu !== undefined" class="secondary">
            {{ t("hop_plan.author") }} ·
            {{ quantities.quantity(authorIbu, "recipeTarget") }}
          </small>
          <p v-for="reason in reasons" :key="reason">{{ reason }}</p>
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
              <div class="dose-fields">
                <div :class="row.passport ? 'package' : 'variety-field'">
                  <strong v-if="row.passport" class="package-name">{{ row.dose.variety }}</strong>
                  <ha-input
                    v-else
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
                  <small class="original">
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

                  <template v-if="row.passport">
                    <div class="package-details">
                      <div>
                        <small v-if="passportBasis(row.passport) || packageLabel(row.passport)">
                          {{
                            [passportBasis(row.passport), packageLabel(row.passport)]
                              .filter(Boolean)
                              .join(" · ")
                          }}
                        </small>
                        <small
                          :title="t('hop_plan.editor_alpha_basis')"
                          :aria-label="t('hop_plan.editor_alpha_basis') + ': ' + assignedAA(row)"
                        >
                          {{ assignedAA(row) }}
                        </small>
                      </div>
                      <ha-icon-button
                        :path="pencilIcon"
                        :label="t('hop_plan.editor_replace_package')"
                        :title="t('hop_plan.editor_replace_package')"
                        :disabled.prop="blocked"
                        @click="picker = { index, returnTo: $event.currentTarget as HTMLElement }"
                      />
                    </div>
                    <small v-if="!estimate(row)">{{ t("hop_plan.editor_not_evaluated") }}</small>
                    <small v-else-if="!estimate(row)?.aging">{{ unavailableAging(row) }}</small>
                  </template>
                  <template v-else>
                    <small v-if="!row.dose.variety.trim()" role="alert">
                      {{ t("hop_plan.editor_variety_error") }}
                    </small>
                    <div class="actions assignment">
                      <ha-button
                        type="button"
                        appearance="plain"
                        :disabled.prop="blocked"
                        @click="picker = { index, returnTo: $event.currentTarget as HTMLElement }"
                      >
                        {{ t("hop_plan.choose_package") }}
                      </ha-button>
                    </div>
                  </template>
                </div>
                <div class="dose-controls">
                  <DecimalInput
                    v-if="!row.dose.unsupported_amount"
                    :value="displayedGrams(row)"
                    :label="t('hop_plan.grams')"
                    :unit="quantityUnitLabel(i18n, 'g')"
                    :disabled="draftLocked"
                    :error="invalidGrams(row) ? t('hop_plan.editor_dose_error') : undefined"
                    appearance="outlined"
                    stack-label
                    upgrade-ha-input
                    @input="editGrams(row, $event)"
                  />
                  <div v-else>
                    <strong>{{ quantity(row.dose.unsupported_amount) }}</strong>
                    <small>{{ t("hop_plan.editor_nonmass") }}</small>
                  </div>
                  <ha-checkbox
                    v-if="adjustable(row)"
                    class="correction"
                    :checked.prop="row.dose.in_correction_group"
                    :aria-label="t('hop_plan.editor_adjust_name', { name: row.dose.variety })"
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
              :disabled.prop="blocked || Boolean(calculationPending) || !canSearch"
              class="hop-search"
              :loading.prop="showCalculation && calculationPending === 'search'"
              @click="calculate(true)"
              >{{ t("hop_plan.search") }}</ha-button
            >
          </div>
        </div>
        <p v-if="searchError" role="status">{{ t(`hop_plan.${searchError}`) }}</p>
        <p v-if="recommendation" class="recommendation" role="status">
          <strong>{{ t(`hop_plan.recommendation_${recommendation.status}`) }}</strong>
          <template v-if="recommendation.reason">
            · {{ t(`hop_plan.${recommendation.reason}`) }}</template
          >
          <template v-if="recommendation.at_limit">
            · {{ t("hop_plan.recommendation_at_limit") }}</template
          >
          <template v-if="recommendation.residual_ibu !== undefined">
            ·
            {{
              t("hop_plan.recommendation_residual", { ibu: ibuText(recommendation.residual_ibu) })
            }}
          </template>
        </p>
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
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 9em), 1fr));
  gap: var(--ha-space-2, 8px);
  align-items: start;
}
@container (width >= 280px) {
  .dose-fields {
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  }
}
.variety-field,
.variety-field ha-input {
  min-inline-size: 0;
  inline-size: 100%;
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
.bitterness {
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
.current-range {
  grid-column: 1 / -1;
}
.bitterness strong {
  font-size: var(--ha-font-size-l, 16px);
}
.forecast-heading {
  font-size: inherit;
}
.editor-metrics {
  display: grid;
  gap: var(--ha-space-1, 4px);
}
.delta,
.secondary {
  color: var(--secondary-text-color);
}
.delta {
  grid-column: 1 / -1;
}
.package-details {
  display: flex;
  align-items: center;
  gap: var(--ha-space-1, 4px);
  --ha-icon-button-size: 44px;
}
.package-details ha-icon-button {
  flex: none;
}
.dose-controls {
  min-inline-size: 0;
}
.range-action ha-spinner {
  --ha-spinner-size: 24px;
}
.editor-metrics {
  padding-block-end: var(--ha-space-3, 12px);
  border-block-end: 1px solid var(--divider-color);
}
</style>
