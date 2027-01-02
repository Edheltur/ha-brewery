<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import ContextMessage from "../../shared/components/context-message.vue";
import { vDescribe } from "../../shared/ha/ha-button-description";
import FermentationAction from "../fermentation/fermentation-action.vue";
import { isFermentationAnchor, useFermentations } from "../fermentation/fermentation-data";
import { computed, nextTick, onScopeDispose, shallowRef, useId, useTemplateRef, watch } from "vue";
import {
  actionFocusAvailable,
  confirmBrewTransition,
  restoreDeletionFocus,
} from "../../shared/ha/ha-confirm-deletion";
import { useHaComponents } from "../../shared/ha/ha-components";
import type { FormDraft } from "../../shared/forms/form-values";
import { forwardHaptic } from "../../shared/ha/ha-haptic";
import BrewActionRow from "./brew-action-row.vue";
import BrewAdditionRow from "./brew-addition-row.vue";
import BrewAdditions from "./brew-additions.vue";
import BrewClock from "./brew-clock.vue";
import MetricCard from "../../shared/components/metric-card.vue";
import MetricGrid from "../../shared/components/metric-grid.vue";
import MoreActions from "../../shared/components/more-actions.vue";
import BrewFormContext from "./brew-form-context.vue";
import BrewGravityRaise from "./brew-gravity-raise.vue";
import BrewHopRefinement from "./brew-hop-refinement.vue";
import BrewCooling from "./brew-cooling.vue";
import BrewMeasurements from "./brew-measurements.vue";
import BrewOperationRow from "./brew-operation-row.vue";
import BrewNoteReference from "./brew-note-reference.vue";
import BrewNoteTrigger from "./brew-note-trigger.vue";
import BrewNoteBody from "./brew-note-body.vue";
import { useBrewNoteReading } from "./brew-note-reading";
import BrewProgram from "./brew-program.vue";
import BrewReadinessGroup from "./brew-readiness-group.vue";
import { stageAppearance } from "./brew-stage-appearance";
import ExpandableSection from "../../shared/components/expandable-section.vue";
import BreweryForm from "../../shared/forms/brewery-form.vue";
import type { FormValues } from "../../shared/forms/models.jsonschema";
import { breweryWsError, wsErrorCode } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import {
  brewDisplay,
  densityDiagnostic,
  warningDescription,
  isTemperedVolume,
  type BrewAction,
  type BrewActionDetail,
  type BrewCommand,
} from "./brew-display";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

const props = defineProps<{
  notesId?: string;
  state: BrewState;
  live: boolean;
  refresh: () => void;
  readSnapshot: (isCurrent?: () => boolean) => Promise<BrewState>;
  mutate: (request: BrewRequest, isCurrent?: () => boolean) => Promise<BrewMutation>;
}>();
const { opening, hass, i18n, formatting, dark, canBrew } = useRecipeScreenUi();
const display = computed(() =>
  brewDisplay(
    i18n.value,
    formatting.value,
    props.state.time_zone,
    props.state.journal.some((row) => row.stage === "water_preparation"),
  ),
);
const spargeVolumes = computed(() => {
  const progress = props.state.sparge;
  if (progress)
    return display.value.spargeVolumes(progress.added_l, progress.planned_l, progress.remaining_l);
  return undefined;
});
const spargeFill = computed(() => {
  const progress = props.state.sparge;
  if (!progress || progress.planned_l <= 0) return undefined;
  const value = Math.max(0, Math.min(progress.added_l, progress.planned_l));
  return { value, max: progress.planned_l, fraction: value / progress.planned_l };
});
const emit = defineEmits<{ openReport: []; openJournal: [] }>();
const id = useId();
const commandRowId = (key: string) => `${id}-${key}`;
const surface = useTemplateRef<HTMLElement>("surface");

const inFlight = shallowRef<string>();
const pending = computed(() => inFlight.value !== undefined);
const appearance = computed(() => stageAppearance(props.state.stage));
const stageColor = computed(() => (dark.value ? appearance.value?.dark : appearance.value?.light));
type Transition = Extract<BrewCommand, { kind: "transition" }>;
const primaryTransitions = computed(() =>
  props.state.commands.filter(
    (command): command is Transition => command.kind === "transition" && command.to !== "cancelled",
  ),
);
function transitionReasons(command: Transition) {
  const missingTransfer =
    ["transfer", "prepare_in_fermenter"].includes(props.state.stage) && !anchors.value.length;
  return [...new Set(command.blocking_actions)]
    .filter((code) => !missingTransfer || code !== "record_transfer_yeast")
    .map((code) => ({
      code,
      text:
        i18n.value.translateOptional(
          code === "record_transfer_yeast"
            ? "brew.blocking.transfer_record_transfer_yeast"
            : `brew.blocking.${props.state.stage}_${code}`,
        ) ??
        display.value.command(props.state.stage, code) ??
        code,
    }));
}
const secondaryCommands = computed(() =>
  props.state.commands.filter(
    (command): command is BrewAction =>
      command.kind === "action" &&
      command.action_type !== "confirm_operation" &&
      command.action_type !== "note" &&
      command.action_type !== "transfer_yeast" &&
      !(props.state.additions?.length && command.action_type === "recipe_addition"),
  ),
);
type MeasurementGroup = "sample" | "wort";
function measurementGroup(
  command: BrewAction,
  hasWortObservation: boolean,
): MeasurementGroup | undefined {
  if (command.action_type !== "measurement") return;
  const { metric, checkpoint } = command.parameters;
  if (metric === "sample") return "sample";
  // A control-point volume measures the same wort as the intermediate observation.
  if (metric === "wort_observation" || (hasWortObservation && metric === "volume" && checkpoint))
    return "wort";
}

const commandRows = computed(() => {
  const commands = secondaryCommands.value;
  const hasWortObservation = commands.some(
    ({ action_type, parameters }) =>
      action_type === "measurement" && parameters.metric === "wort_observation",
  );
  const rows = new Map<string, { key: string; group?: MeasurementGroup; actions: BrewAction[] }>();
  for (const command of commands) {
    const group = measurementGroup(command, hasWortObservation);
    const key = group ? `measurement:${group}` : command.name;
    const row = rows.get(key);
    if (row) row.actions.push(command);
    else rows.set(key, { key, group, actions: [command] });
  }
  return [...rows.values()].map((row) => {
    const { action_type, parameters } = row.actions[0];
    const sparge = action_type === "portioned_addition";
    const portion = sparge && isTemperedVolume(parameters.volume) ? parameters.volume : undefined;
    return { ...row, sparge, portion };
  });
});

const orderedRows = computed(() => {
  const rows = commandRows.value.map<{
    key: string;
    row?: (typeof commandRows.value)[number];
    refinement?: true;
  }>((row) =>
    row.actions[0].action_type === "hop_refinement"
      ? { key: "hop-refinement", refinement: true }
      : { key: `command:${row.key}`, row },
  );
  // Keep the owner mounted after the command disappears so an unresolved write can be checked.
  if (!rows.some(({ key }) => key === "hop-refinement")) rows.push({ key: "hop-refinement" });
  return rows;
});

function availableAction(command: BrewAction) {
  return !command.parameters.unavailable_reason;
}

function defaultAction(actions: BrewAction[]) {
  return (
    actions.find((command) => availableAction(command) && !command.parameters.checkpoint) ??
    actions.find(availableAction)
  );
}

const { state: destinationControl } = useHaComponents(
  () =>
    commandRows.value.some(({ actions }) => actions.filter(availableAction).length > 1)
      ? ["radios"]
      : [],
  () => hass.value,
  () => surface.value,
);
const topUp = computed(() =>
  secondaryCommands.value.find((command) => command.action_type === "top_up_water"),
);
const kettle = computed(() => {
  const values = topUp.value?.parameters.kettle;
  if (!values || typeof values !== "object") return undefined;
  const densitySg = "density_sg" in values ? values.density_sg : undefined;
  const targetSg = "target_sg" in values ? values.target_sg : undefined;
  const hot = topUp.value?.parameters.boil_correction === true;
  const volumeKey = hot ? "volume_at_100_c_l" : "volume_l";
  const plannedKey = hot ? "planned_volume_at_100_c_l" : "planned_volume_l";
  const volume = (key: string) => {
    const value = (values as Record<string, unknown>)[key];
    return typeof value === "number"
      ? (display.value.quantity({ value, unit: "l" }, "measuredVolume") ?? "—")
      : "—";
  };
  const sg = (value: unknown) =>
    typeof value === "number" ? display.value.measurement({ value, unit: "sg" }) : "—";
  return {
    density: sg(densitySg),
    densityStale: "density_stale" in values && values.density_stale === true,
    target: sg(targetSg),
    hot,
    volume: volume(volumeKey),
    planned: volume(plannedKey),
    estimated:
      typeof (values as Record<string, unknown>)[volumeKey] === "number" &&
      "volume_estimated" in values &&
      values.volume_estimated === true,
  };
});
const boilCorrection = computed<
  (BrewActionDetail & { loss?: string; hops?: boolean; verify?: boolean }) | undefined
>(() => {
  const command = topUp.value;
  if (!command || command.parameters.boil_correction !== true) return undefined;
  const { boil_down: offer, reason } = command.parameters;
  const { t } = i18n.value;
  if (
    offer &&
    typeof offer === "object" &&
    "target_at_100_c_l" in offer &&
    typeof offer.target_at_100_c_l === "number" &&
    "evaporate_at_100_c_l" in offer &&
    typeof offer.evaporate_at_100_c_l === "number"
  ) {
    const liters = (value: number) =>
      display.value.quantity({ value, unit: "l" }, "calculatedWater") ?? "";
    return {
      text: t("brew.messages.boil_down_target", {
        target: liters(offer.target_at_100_c_l),
        evaporate: liters(offer.evaporate_at_100_c_l),
      }),
      loss:
        "yield_loss_l" in offer && typeof offer.yield_loss_l === "number"
          ? t("brew.messages.boil_down_yield_loss", { amount: liters(offer.yield_loss_l) })
          : undefined,
      hops: "hops_added" in offer && offer.hops_added === true,
      verify: true,
    };
  }
  if (command.parameters.close_to_target === true)
    return { text: t("brew.messages.boil_correction_not_needed") };
  if (reason === "missing_dilution_inputs") {
    const { density_unavailable: unavailable, missing_reading: missing } = command.parameters;
    if (
      typeof unavailable === "string" &&
      i18n.value.translateOptional(`ui.density.${unavailable}`)
    )
      return densityDetail(unavailable);
    return {
      text: t(
        missing === "volume"
          ? "brew.messages.boil_correction_fresh_volume"
          : missing === "gravity"
            ? "brew.messages.boil_correction_fresh_gravity"
            : "brew.messages.boil_correction_fresh_pair",
      ),
    };
  }
  return { text: dilutionDetail(command.parameters) };
});
const note = computed(() =>
  props.state.commands.find(
    (command) => command.kind === "action" && command.action_type === "note",
  ),
);
const cancelTransition = computed(() =>
  props.state.commands.find(
    (command) => command.kind === "transition" && command.to === "cancelled",
  ),
);
const cancelling = shallowRef<{ name: string; trigger: HTMLElement }>();
const cancelPending = computed(
  () => cancelling.value !== undefined && inFlight.value === cancelling.value.name,
);
// Completed confirmations leave the command list. Keep their row and details while this stage is open.
const repeatableOperations = new Set([
  "clarify_steeping",
  "record_steeping",
  "confirm_og_basis",
  "register_portion",
]);
const operationCommands = shallowRef(new Map<string, BrewAction | undefined>());
const operations = computed(() => {
  const available = new Set(props.state.commands.map(({ name }) => name));
  const finished = new Map(
    props.state.journal
      .findLast(({ stage }) => stage === props.state.stage)
      ?.entries.flatMap(({ entry, can_delete }) =>
        entry.type === "operation_completed" && !repeatableOperations.has(entry.action)
          ? [[entry.action, { entry, can_delete }] as const]
          : [],
      ),
  );
  return [...operationCommands.value].flatMap(([name, command]) => {
    const fact = finished.get(name);
    return fact || available.has(name) ? [{ name, command, fact }] : [];
  });
});

const chillerSchedule = computed(() => {
  const schedule = props.state.chiller_schedule;
  if (!schedule) return undefined;
  const relative =
    display.value.relativeTiming(schedule.timing) ?? i18n.value.t("process.timing.unscheduled");
  return (
    display.value.boilSchedule(schedule.elapsed_seconds, schedule.due_at) ?? {
      text: relative,
      accessible: relative,
    }
  );
});

const readinessGroups = {
  prepare_grain: "grain",
  mineralize_water: "water",
  prepare_brewery: "brewery",
  prepare_instruments: "instruments",
} as const;
const readiness = computed(() =>
  Object.entries(readinessGroups).flatMap(([name, section]) => {
    const row = operations.value.find((operation) => operation.name === name);
    return row ? [{ ...row, section }] : [];
  }),
);

const visibleReadiness = computed(() => {
  if (props.state.stage === "preparation")
    return props.state.stage_program ? readiness.value : operations.value;
  if (props.state.stage === "cooling")
    return operations.value.filter(({ name }) => name === "prepare_fermenter");
  return [];
});

function visibleTransitionReasons(command: Transition) {
  return transitionReasons(command).filter(
    ({ code }) =>
      (code !== "record_transfer_yeast" || !anchors.value.length) &&
      !visibleReadiness.value.some(({ name, fact }) => name === code && !fact),
  );
}

watch(
  () => props.state,
  (state, previous) => {
    const rows =
      state.stage === previous?.stage && state.stage_started_at === previous.stage_started_at
        ? new Map(operationCommands.value)
        : new Map<string, BrewAction | undefined>();
    for (const { entry } of state.journal.findLast(({ stage }) => stage === state.stage)?.entries ??
      []) {
      if (
        entry.type === "operation_completed" &&
        !repeatableOperations.has(entry.action) &&
        !rows.has(entry.action)
      )
        rows.set(entry.action, undefined);
    }
    for (const command of state.commands) {
      if (command.kind === "action" && command.action_type === "confirm_operation")
        rows.set(command.name, command);
    }
    operationCommands.value = rows;
  },
  { immediate: true, flush: "sync" },
);
const draft = shallowRef<{
  stage: string;
  revision: number;
  action: BrewAction;
  transfer?: { id: string; label: string };
  row?: (typeof commandRows.value)[number];
  stageStartedAt?: string;
  inputs?: Map<string, FormDraft>;
  useRadio?: boolean;
}>();
const emptyFormDraft: FormDraft = { edits: {}, numbers: {} };
const stageHeading = useTemplateRef<HTMLElement>("stageHeading");
const reading = useBrewNoteReading();
watch(stageHeading, (heading) => reading?.setStageHeading(heading ?? undefined));
const mashNotes = computed(
  () => props.state.recipe_notes?.groups.find(({ key }) => key === "mash")?.notes ?? [],
);
const unattachedStepNotes = computed(() => {
  if (props.state.stage === "lautering") return mashNotes.value.filter(({ sparge }) => sparge);
  if (props.state.stage !== "mashing") return [];
  const rests = props.state.stage_program?.mash?.rests;
  return mashNotes.value.filter(
    ({ kind, sparge, source_index }) =>
      kind === "step" && !sparge && !rests?.some((rest) => rest.source_index === source_index),
  );
});
const draftHeading = useTemplateRef<HTMLElement>("draftHeading");
const draftForm = useTemplateRef<InstanceType<typeof BreweryForm>>("draftForm");
const disabledDraft = computed(
  () =>
    pending.value ||
    !props.live ||
    !canBrew.value ||
    draft.value?.revision !== props.state.revision,
);
const destinations = computed(() => draft.value?.row?.actions.filter(availableAction) ?? []);

function rowTitle(row: (typeof commandRows.value)[number], stage = props.state.stage) {
  const first = row.actions[0];
  if (row.portion) {
    const amount = display.value.quantity(row.portion.volume, "source") ?? "";
    if (first.name === "add_main_water" || first.name === "add_dilution_water")
      return [title(first, stage), amount].filter(Boolean).join(" · ");
    return i18n.value.t("brew.actions.add_sparge_portion", { amount });
  }
  if (row.sparge && first.name === "add_manual_sparge_water")
    return i18n.value.t("brew.actions.other_sparge_portion");

  if (row.group && (row.actions.length > 1 || !first.parameters.checkpoint))
    return i18n.value.t(`brew.measurement_actions.${row.group}`) ?? title(first, stage);
  if (first.action_type === "wort_transfer")
    return i18n.value.t("brew.measurement_actions.add_transfer") ?? title(first, stage);
  return title(first, stage);
}

function destinationTitle(command: BrewAction, stage: string) {
  return command.parameters.checkpoint
    ? title(command, stage)
    : i18n.value.t("brew.measurement_actions.intermediate");
}

function dilutionDetail(offer: Record<string, unknown>) {
  const { t, translateOptional } = i18n.value;
  const {
    recommended_top_up_volume: recommended,
    top_up_below_step: belowStep,
    close_to_target: close,
    correction_final_volume_l: finalVolume,
    reason,
  } = offer;
  let amount: string | undefined;
  if (isTemperedVolume(belowStep)) amount = display.value.quantity(belowStep.volume, "topUp");
  else if (isTemperedVolume(recommended))
    amount = display.value.temperedVolume(recommended, "topUp");
  return [
    amount
      ? t("brew.messages.recommended_top_up", { amount })
      : typeof reason === "string"
        ? translateOptional(`brew.messages.${reason}`)
        : undefined,
    typeof finalVolume === "number"
      ? t("brew.messages.density_correction_volume", {
          amount: display.value.quantity({ value: finalVolume, unit: "l" }, "measurement") ?? "",
        })
      : undefined,
    close === true ? t("brew.messages.density_correction_close") : undefined,
    amount && offer.boil_correction === true
      ? t("brew.messages.boil_correction_dilution_scope")
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

function topUpDetail(command: BrewAction): BrewActionDetail | undefined {
  const { density_unavailable: unavailable } = command.parameters;
  const { translateOptional } = i18n.value;
  if (typeof unavailable === "string" && translateOptional(`ui.density.${unavailable}`))
    return densityDetail(unavailable);
  const text = dilutionDetail(command.parameters);
  if (text) return { text };
}

function densityDetail(code: string, context?: string): BrewActionDetail {
  const diagnostic = densityDiagnostic(i18n.value, `ui.density.${code}`, context);
  return {
    text: diagnostic.text,
    diagnostic: {
      ...diagnostic,
      code,
      description: warningDescription(i18n.value, diagnostic.description),
    },
  };
}

function rowDetails(row: (typeof commandRows.value)[number]) {
  const details: BrewActionDetail[] = [];
  const seenReasons = new Set<string>();
  const rowUnavailable = canBrew.value && !row.actions.some(availableAction);
  const hasBlockingReason =
    rowUnavailable &&
    row.actions.some(
      ({ parameters: { unavailable_reason } }) =>
        unavailable_reason === "no_sample_instruments" ||
        unavailable_reason === "no_density_instruments",
    );
  const { t } = i18n.value;
  for (const command of row.actions) {
    const { unavailable_reason, density_unavailable } = command.parameters;
    if (typeof unavailable_reason === "string" && !seenReasons.has(unavailable_reason)) {
      seenReasons.add(unavailable_reason);
      if (unavailable_reason === "no_density_instruments")
        details.push({ ...densityDetail(unavailable_reason), blockingReason: rowUnavailable });
      if (unavailable_reason === "no_sample_instruments") {
        const text = t("brew.sample.no_instruments") ?? "";
        details.push({
          text,
          blockingReason: rowUnavailable,
          diagnostic: {
            code: unavailable_reason,
            text,
            description: warningDescription(i18n.value, text),
          },
        });
      }
    }

    const instructions: BrewActionDetail[] = [];
    if (!hasBlockingReason) {
      for (const { key, args } of command.hints)
        instructions.push({ text: display.value.hint(key, args) });
    }

    if (command.action_type === "top_up_water") {
      const offers = command.parameters.portion_offers;
      if (typeof offers === "object" && offers !== null) {
        for (const [portion, offer] of Object.entries(offers)) {
          const detail = dilutionDetail(offer);
          if (detail) instructions.push({ text: `${offer.label ?? portion} · ${detail}` });
        }
      } else if (command.parameters.boil_correction !== true) {
        const detail = topUpDetail(command);
        if (detail) instructions.push(detail);
      }
    } else if (typeof density_unavailable === "string")
      details.push(
        densityDetail(
          density_unavailable,
          row.actions.length > 1 ? destinationTitle(command, props.state.stage) : undefined,
        ),
      );
    for (const timing of command.timing) {
      const due = timing.due_at;
      const clock = due ? display.value.plannedTime(due) : undefined;
      const relative = display.value.timing(command, timing);
      const unscheduled = !due && !timing.timing ? t("process.timing.unscheduled") : undefined;
      instructions.push({
        text: [relative, unscheduled].filter(Boolean).join(" · "),
        due: due && clock ? { datetime: due, label: clock } : undefined,
      });
    }

    const visible = instructions.filter(({ text, due }) => text || due);
    if (row.actions.length > 1 && visible.length) {
      const first = visible[0];
      first.text = [destinationTitle(command, props.state.stage), first.text]
        .filter(Boolean)
        .join(" · ");
    }
    details.push(...visible);
  }
  return details.filter(({ text, due }) => text || due);
}

function openRow(row: (typeof commandRows.value)[number], target: EventTarget | null) {
  const action = defaultAction(row.actions);
  if (!action || disabled.value) return;
  choose(action, target);
  if (!draft.value) return;
  draft.value = {
    ...draft.value,
    row,
    stageStartedAt: props.state.stage_started_at,
    inputs: row.actions.length > 1 ? new Map() : undefined,
    // Keep an open destination picker mounted through late HA registration.
    // Reopening uses HA radio controls once ready.
    useRadio: destinationControl.value === "ready",
  };
  void nextTick(() => draftHeading.value?.focus());
}

function selectDestination(name: string) {
  const current = draft.value;
  if (!current || disabledDraft.value) return;
  const action = destinations.value.find((command) => command.name === name);
  if (!action || current.action === action) return;
  failure.value = undefined;
  draft.value = { ...current, action };
}

function saveDraftInput(input: FormDraft) {
  const current = draft.value;
  current?.inputs?.set(current.action.name, input);
}

type Draft = NonNullable<typeof draft.value>;
type RowDraft = Draft & { row: NonNullable<Draft["row"]> };
type DraftFocus = "pending" | "retry" | "row";
const focusRequest = shallowRef<{ editor: RowDraft; destination: DraftFocus }>();
let focusListener: AbortController | undefined;

function clearFocusRequest() {
  focusListener?.abort();
  focusListener = undefined;
  focusRequest.value = undefined;
}

onScopeDispose(clearFocusRequest);

function requestDraftFocus(destination: DraftFocus) {
  const editor = draft.value;
  const form = draftForm.value?.$el as HTMLElement | undefined;
  if (!editor?.row || !form?.isConnected) return;
  const root = form.getRootNode();
  const active = root instanceof ShadowRoot ? root.activeElement : form.ownerDocument.activeElement;
  if (active !== draftHeading.value && !actionFocusAvailable(form) && !form.contains(active))
    return;

  clearFocusRequest();
  const listener = (focusListener = new AbortController());
  for (const target of new Set([root, form.ownerDocument])) {
    target.addEventListener("focusin", clearFocusRequest, {
      capture: true,
      signal: listener.signal,
    });
  }
  focusRequest.value = { editor: { ...editor, row: editor.row }, destination };
}

function finishDraftFocus(destination: "retry" | "row") {
  const request = focusRequest.value;
  if (request?.destination === "pending") focusRequest.value = { ...request, destination };
}

function cancelDraft() {
  requestDraftFocus("row");
  draft.value = undefined;
  failure.value = undefined;
}
const latestMashPh = computed(() => {
  const mash = props.state.journal.findLast(({ stage }) => stage === "mashing");
  for (const { entry } of [...(mash?.entries ?? [])].reverse()) {
    if (entry.type === "sample" && entry.ph)
      return { value: entry.ph.value.value, time: entry.occurred_at };
    if (entry.type === "measurement" && entry.metric === "ph")
      return { value: entry.value.value, time: entry.occurred_at };
  }
  return undefined;
});
function mashPhAge(readingTime: string, elapsed: number | undefined) {
  const now =
    elapsed === undefined
      ? Date.parse(props.state.observed_at)
      : Date.parse(props.state.stage_started_at) + elapsed * 1000;
  return display.value.duration(Math.max(0, (now - Date.parse(readingTime)) / 1000));
}
function phNumber(value: number) {
  return display.value.measurement({ value, unit: "pH" });
}
const mashPhSeverity = computed(() => {
  const reading = latestMashPh.value;
  const target = props.state.mash_ph_target;
  if (!reading || !target) return null;
  return reading.value >= target.lower && reading.value <= target.upper ? "success" : "warning";
});

const confirmation = shallowRef<{
  stage: string;
  revision: number;
  name: string;
  skipped: string[];
  cancelling?: boolean;
  trigger: HTMLElement;
}>();
const failure = shallowRef<{ message?: string; path?: string; fieldMessageKey?: string }>();
const blocked = computed(() => pending.value || Boolean(draft.value || confirmation.value));
const manualHints = computed(() => {
  const stage = props.state.stage;
  return (props.state.manual_additions ?? []).filter(
    (hint) =>
      stage === "preparation" ||
      (hint.missing_operation &&
        (hint.phase_reason === "incompatible_phase"
          ? stage === "mixing"
          : !hint.phase || stage === (hint.phase === "mash" ? "mashing" : hint.phase))),
  );
});
const disabled = computed(() => blocked.value || !props.live || !canBrew.value);
watch(
  [focusRequest, () => props.live, () => props.state, pending, draft, disabled],
  async ([request, live, state, saving, currentDraft, rowDisabled], _, onCleanup) => {
    if (!request || request.destination === "pending") return;
    const { editor } = request;
    const retry = request.destination === "retry";
    if (retry ? currentDraft?.action !== editor.action : currentDraft) {
      clearFocusRequest();
      return;
    }
    if (!live || saving) return;

    let active = true;
    onCleanup(() => (active = false));
    const current = () => active && focusRequest.value === request && props.live && !pending.value;
    let target: HTMLElement | null | undefined;
    if (retry) {
      const form = draftForm.value?.$el as HTMLElement | undefined;
      target = disabledDraft.value
        ? draftHeading.value
        : form?.querySelector<HTMLElement>(".confirm");
    } else {
      const sameRow =
        !rowDisabled &&
        editor.stage === state.stage &&
        editor.stageStartedAt === state.stage_started_at &&
        commandRows.value.find(
          (row) =>
            row.key === editor.row.key &&
            row.actions.some(
              (action) =>
                action.name === editor.action.name &&
                action.action_type === editor.action.action_type &&
                action.parameters.metric === editor.action.parameters.metric &&
                action.parameters.checkpoint === editor.action.parameters.checkpoint &&
                availableAction(action),
            ),
        );
      if (sameRow)
        target = surface.value?.querySelector<HTMLElement>(
          `#${CSS.escape(commandRowId(sameRow.key))}`,
        );
      target ??= stageHeading.value;
    }
    if (target) await restoreDeletionFocus(target, current);
    if (current()) clearFocusRequest();
  },
  { flush: "post" },
);
watch(
  [cancelling, () => props.live, blocked],
  async ([request, live, busy], _, onCleanup) => {
    if (!request || !live || busy) return;
    let active = true;
    onCleanup(() => (active = false));
    const current = () => active && cancelling.value === request && props.live && !blocked.value;
    await restoreDeletionFocus(
      request.trigger,
      () => current() && actionFocusAvailable(request.trigger),
    );
    if (current()) cancelling.value = undefined;
  },
  { flush: "post" },
);
let openDialog: AbortController | undefined;
let warned: typeof confirmation.value;
onScopeDispose(() => openDialog?.abort());

watch(
  [confirmation, pending, () => props.live, () => props.state.revision],
  ([value, saving, live, revision]) => {
    if (!value || saving || !live) return;
    if (revision !== value.revision) {
      if (props.state.stage !== "completed")
        failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
      if (openDialog) openDialog.abort();
      else confirmation.value = undefined;
      return;
    }
    if (openDialog) return;
    const dialog = (openDialog = new AbortController());
    const label = display.value.command(value.stage, value.name);
    confirmBrewTransition(value.trigger, {
      title: (value.cancelling ? label : i18n.value.t("process.stage_exit.title")) ?? label,
      text:
        i18n.value.t(
          value.cancelling
            ? "brew.messages.cancel_question"
            : value.skipped.some(
                  (name) =>
                    name === "measure_pre_boil_sample" ||
                    name === "measure_start_volume" ||
                    name === "measure_end_sample" ||
                    name === "measure_end_volume",
                )
              ? "brew.messages.checkpoint_skipped"
              : "process.stage_exit.warning",
        ) ?? "",
      items: value.skipped.map((name) => display.value.command(value.stage, name)),
      status: failure.value?.message,
      cancel: i18n.value.t("ui.actions.cancel") ?? "",
      confirm: (value.cancelling ? label : i18n.value.t("process.stage_exit.confirm")) ?? label,
      variant: value.cancelling ? "danger" : "brand",
      signal: dialog.signal,
      accept: confirmTransition,
      closed: (accepted) => {
        openDialog = undefined;
        if (accepted || confirmation.value !== value) return;
        confirmation.value = undefined;
        void nextTick(() => restoreDeletionFocus(value.trigger, () => !disabled.value));
      },
    });
    if (!value.cancelling && warned !== value) {
      warned = value;
      forwardHaptic(surface.value, "warning");
    }
  },
  { flush: "post" },
);
defineExpose({ blocked });

function title(command: BrewCommand, stage = props.state.stage) {
  let amount: string | undefined;
  if (command.kind === "action") {
    const portion = command.parameters.volume;
    if (portion && typeof portion === "object" && "volume" in portion)
      amount = display.value.quantity(portion.volume, "source");
  }
  return display.value.command(stage, command.name, amount);
}

function actionIcon(command: BrewAction) {
  switch (command.action_type) {
    case "recipe_addition":
      if (command.parameters.ingredient_kind === "malt") return "mdi:barley";
      if (command.parameters.ingredient_kind === "hop") return "mdi:hops";
      return;
    case "wort_transfer":
    case "fermenter_preparation":
      return "mdi:plus";
    case "transfer_readings":
      return "mdi:beaker-outline";
    case "measurement":
      if (
        command.parameters.metric === "wort_observation" ||
        command.parameters.metric === "volume"
      )
        return "mdi:beaker-outline";
      return ["temperature", "mash_water_volume"].includes(String(command.parameters.metric))
        ? "mdi:thermometer-water"
        : "mdi:flask-outline";
    case "portioned_addition":
    case "top_up_water":
      return "mdi:water-plus";
    case "acid_addition":
      return "mdi:eyedropper";
    case "gravity_ingredient":
      return props.state.stage === "boil" ? "mdi:package-variant-plus" : undefined;
    case "boil_conditions":
      return "mdi:fire";
  }
}

function commandFeedback(command: BrewCommand | undefined) {
  if (command?.kind === "transition" && command.to !== "cancelled") return "success";
  if (command?.kind === "action") {
    if (command.action_type === "confirm_operation" || command.action_type === "recipe_addition")
      return "light";
    if (command.action_type === "portioned_addition" && !command.form.schema.length) return "light";
  }
}

async function commit(
  request: BrewRequest,
  name: string,
  command: BrewCommand | undefined,
  feedback?: "selection",
  trigger?: HTMLElement,
) {
  if (pending.value || !props.live || !canBrew.value) return;
  inFlight.value = name;
  failure.value = undefined;
  const haptic = feedback ?? commandFeedback(command);
  try {
    const result = await props.mutate(request);
    if (result.outcome === "confirmation_required") {
      if (!trigger) return;
      confirmation.value = {
        stage: result.state.stage,
        revision: request.expected_revision,
        name,
        skipped: result.skipped_actions,
        trigger,
      };
    } else {
      confirmation.value = undefined;
      if (result.outcome === "applied") {
        finishDraftFocus("row");
        draft.value = undefined;
        if (haptic) forwardHaptic(surface.value, haptic);
      } else {
        failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
        finishDraftFocus("retry");
        if (haptic) forwardHaptic(surface.value, "failure");
      }
    }
  } catch (error) {
    const code = wsErrorCode(error);
    if (
      typeof code === "string" &&
      error &&
      typeof error === "object" &&
      (("translation_domain" in error && error.translation_domain === "brewery") ||
        code === "unauthorized" ||
        code === "invalid_format")
    ) {
      failure.value = await breweryWsError(hass.value, error);
      finishDraftFocus("retry");
      if (haptic) forwardHaptic(surface.value, "failure");
    } else {
      failure.value = { message: i18n.value.t("brew.messages.mutation_uncertain") };
      if (surface.value?.isConnected) props.refresh();
    }
  } finally {
    if (focusRequest.value?.destination === "pending") clearFocusRequest();
    inFlight.value = undefined;
  }
}

function execute(
  command: BrewCommand,
  revision: number,
  values?: FormValues,
  confirming = false,
  trigger?: HTMLElement,
) {
  return commit(
    {
      type: "brewery/brews/execute",
      batch_id: props.state.batch_id,
      expected_revision: revision,
      action: command.name,
      ...(command.name === "finish_water"
        ? { values: { water_composition: waterComposition.value } }
        : values === undefined
          ? {}
          : { values }),
      ...(confirming ? { confirm_skips: true } : {}),
    },
    command.name,
    command,
    undefined,
    trigger,
  );
}

const waterComposition = shallowRef("unknown");
watch([() => props.state.batch_id, () => props.state.stage], () => {
  waterComposition.value = "unknown";
});
const finishWater = computed(() =>
  props.state.commands.some(({ name }) => name === "finish_water"),
);
const { state: waterCompositionControl } = useHaComponents(
  () => (finishWater.value ? ["select"] : []),
  () => hass.value,
  () => surface.value,
);
const waterCompositionOptions = computed(() =>
  ["unknown", "pure_ro", "modified"].map((value) => ({
    value,
    label: i18n.value.translateDynamic(`carbonation.water_composition_${value}`) ?? value,
  })),
);

function choose(command: BrewCommand, target?: EventTarget | null) {
  if (
    disabled.value ||
    (command.kind === "transition" && command.blocking_actions?.length) ||
    (command.kind === "action" && command.parameters.unavailable_reason)
  )
    return;
  failure.value = undefined;
  const trigger = target instanceof HTMLElement ? target : undefined;
  if (command.kind === "transition" && command.to === "cancelled") {
    if (!trigger) return;
    confirmation.value = {
      trigger,
      stage: props.state.stage,
      revision: props.state.revision,
      name: command.name,
      skipped: [],
      cancelling: true,
    };
  } else if (command.kind === "action" && command.form.schema.length) {
    draft.value = { stage: props.state.stage, revision: props.state.revision, action: command };
  } else void execute(command, props.state.revision, undefined, false, trigger);
}

function selectMoreAction(action: string, trigger: HTMLElement) {
  if (blocked.value) return;
  if (action === "report" && props.live) emit("openReport");
  if (action === "journal") emit("openJournal");
  if (action === "note" && note.value) choose(note.value, trigger);
  if (action === "cancel" && cancelTransition.value) choose(cancelTransition.value, trigger);
}

function confirmTransition() {
  const current = confirmation.value;
  if (!current) return;
  if (!props.live || !canBrew.value || props.state.revision !== current.revision) {
    confirmation.value = undefined;
    return;
  }
  const command = props.state.commands.find(({ name }) => name === current.name);
  if (!command || command.kind !== "transition" || command.blocking_actions?.length) {
    confirmation.value = undefined;
    return;
  }
  if (current.cancelling) {
    confirmation.value = undefined;
    cancelling.value = { name: command.name, trigger: current.trigger };
    void execute(command, current.revision, undefined, false, current.trigger);
  } else {
    void execute(command, current.revision, undefined, true, current.trigger);
  }
}

const additions = computed(() =>
  (props.state.additions ?? []).map((position) => {
    const key = `${position.kind}:${position.index}`;
    const fact = props.state.journal
      .find(({ stage }) => stage === props.state.stage)
      ?.entries.find(
        ({ entry }) =>
          entry.type === "ingredient_added" &&
          entry.ingredient_kind === position.kind &&
          entry.recipe_addition_index === position.index,
      );
    const command = props.state.commands.find(
      (candidate): candidate is BrewAction =>
        candidate.kind === "action" &&
        candidate.name === position.command &&
        candidate.timing.some((timing) => timing.recipe_addition_index === position.index),
    );
    return { position, key, fact, command };
  }),
);

function toggleAddition(row: (typeof additions.value)[number]) {
  if (disabled.value) return;
  const common = {
    batch_id: props.state.batch_id,
    expected_revision: props.state.revision,
  };
  if (row.fact?.can_delete) {
    void commit(
      { ...common, type: "brewery/brews/delete_entry", entry_id: row.fact.entry.id },
      row.key,
      row.command,
      "selection",
    );
  } else if (!row.fact && row.command) {
    void commit(
      {
        ...common,
        type: "brewery/brews/execute",
        action: row.command.name,
        values: { recipe_addition_index: String(row.position.index) },
      },
      row.key,
      row.command,
    );
  }
}

const anchors = computed(
  () =>
    props.state.journal
      .find(({ stage }) => stage === props.state.stage)
      ?.entries.flatMap((row) =>
        isFermentationAnchor(row.entry) ? [{ ...row, entry: row.entry }] : [],
      ) ?? [],
);
const fermentationData = useFermentations(() => anchors.value.map(({ entry }) => entry));
const transferYeastBlocker = computed(
  () =>
    primaryTransitions.value
      .flatMap(transitionReasons)
      .find(({ code }) => code === "record_transfer_yeast")?.text,
);
const yeastCommand = computed(() =>
  props.state.commands.find(
    (command): command is BrewAction =>
      command.kind === "action" && command.action_type === "transfer_yeast",
  ),
);

function transferLabel(index: number) {
  return `${i18n.value.t("brew.journal.types.transfer.title")} ${index + 1}`;
}

function yeastAnchorLabel(row: (typeof anchors.value)[number], index: number) {
  const { entry } = row;
  return (
    row.portion_label ??
    (entry.type === "fermenter_preparation" ? entry.name : transferLabel(index))
  );
}

function executeYeast(command: BrewAction, revision: number, id: string, values: FormValues) {
  return commit(
    {
      type: "brewery/brews/execute",
      batch_id: props.state.batch_id,
      expected_revision: revision,
      action: command.name,
      values: { ...values, entry_id: id },
    },
    id,
    command,
    values.yeast_index === "none" ? "selection" : undefined,
  );
}

function toggleYeast(row: (typeof anchors.value)[number], label: string) {
  const command = yeastCommand.value;
  if (!command || disabled.value) return;
  const choices = command.parameters.yeast_choices;
  if (!Array.isArray(choices) || !choices.length) return;
  const id = row.entry.id;
  const index = row.entry.yeast_index;
  if (index !== null || choices.length === 1) {
    void executeYeast(command, props.state.revision, id, {
      yeast_index: index === null ? "0" : "none",
    });
    return;
  }
  draft.value = {
    stage: props.state.stage,
    revision: props.state.revision,
    action: command,
    transfer: { id, label },
  };
}

function submitDraft(values: FormValues) {
  const current = draft.value;
  if (!current || disabledDraft.value) return;
  requestDraftFocus("pending");
  if (current.transfer) {
    void executeYeast(current.action, current.revision, current.transfer.id, values);
  } else {
    void execute(current.action, current.revision, values);
  }
}

function toggleOperation(row: (typeof operations.value)[number]) {
  if (disabled.value) return;
  if (!row.fact) {
    if (row.command) choose(row.command);
    return;
  }
  if (!row.fact.can_delete) return;
  void commit(
    {
      type: "brewery/brews/delete_entry",
      batch_id: props.state.batch_id,
      expected_revision: props.state.revision,
      entry_id: row.fact.entry.id,
    },
    row.name,
    row.command,
    "selection",
  );
}
const showCommand = useDelayedPending(() => inFlight.value);
</script>

<template>
  <div ref="surface" class="brew-controls" :aria-busy="!live">
    <header
      class="stage"
      :style="{
        /* ha-lint-disable-next-line ha-colors -- Stage heading follows the report series. */
        color: stageColor,
      }"
    >
      <ha-icon v-if="appearance" :icon="appearance.icon" aria-hidden="true" />
      <h3 ref="stageHeading" tabindex="-1">{{ display.stage(state.stage) }}</h3>
      <BrewClock v-slot="{ elapsed }">
        <time v-if="elapsed !== undefined" :aria-label="i18n.t('brew.fields.elapsed_duration')">
          {{ display.timer(elapsed) }}
        </time>
      </BrewClock>
    </header>
    <ha-alert
      v-if="state.commands.some(({ name }) => name === 'finish_mixture')"
      alert-type="warning"
    >
      {{ i18n.translateDynamic("carbonation.juice_storage") }}
    </ha-alert>
    <MetricGrid v-if="state.heat" class="heat-summary">
      <MetricCard
        :label="i18n.t('brew.fields.planned_duration')"
        :value="display.timer(state.heat.duration_seconds)"
      />
      <MetricCard
        :label="i18n.t('brew.preparation.heating_temperature')"
        :value="display.quantity({ value: state.heat.target_temperature_c, unit: 'C' })"
      />
    </MetricGrid>
    <section
      v-if="state.recipe_notes && notesId && reading"
      :id="notesId"
      :hidden="reading.opened.value !== 'reference'"
      :aria-label="i18n.t('ui.recipe_notes.title')"
    >
      <BrewNoteReference
        v-if="reading.opened.value === 'reference'"
        :projection="state.recipe_notes"
      />
    </section>
    <div v-if="state.recipe_notes && reading && unattachedStepNotes.length">
      <div v-for="note in unattachedStepNotes" :key="note.source_index">
        {{ note.title }}
        <BrewNoteTrigger
          :area="`step-${note.source_index}`"
          :controls="`${id}-step-note-${note.source_index}`"
          :label="i18n.t('ui.recipe_notes.step', { name: note.title ?? '' })"
        />
        <div :id="`${id}-step-note-${note.source_index}`">
          <BrewNoteBody
            v-if="reading.opened.value === `step-${note.source_index}`"
            :notes="[{ ...note, title: undefined }]"
            :scale="state.recipe_notes.scale"
            @finish="reading.finish()"
          />
        </div>
      </div>
    </div>
    <div v-if="state.stage === 'mashing'" class="mash-ph">
      <MetricGrid>
        <MetricCard
          :label="i18n.t('ui.planning.active_mash_ph_target')"
          :value="
            state.mash_ph_target
              ? `${phNumber(state.mash_ph_target.lower)}–${phNumber(state.mash_ph_target.upper)}`
              : i18n.t('ui.planning.unknown')
          "
        />
        <MetricCard :label="i18n.t('ui.planning.latest_mash_ph')">
          <template v-if="latestMashPh">
            {{ phNumber(latestMashPh.value) }}
          </template>
          <ContextMessage v-else severity="info" inline>
            {{ i18n.t("ui.states.no_data") }}
          </ContextMessage>
          <template v-if="latestMashPh" #hint>
            <BrewClock v-slot="{ elapsed }">
              {{
                i18n.t("ui.planning.mash_ph_age", { age: mashPhAge(latestMashPh.time, elapsed) })
              }}
            </BrewClock>
          </template>
        </MetricCard>
      </MetricGrid>
      <ContextMessage v-if="mashPhSeverity" :severity="mashPhSeverity" inline>
        {{
          i18n.t(
            mashPhSeverity === "success"
              ? "ui.planning.mash_ph_within"
              : "ui.planning.mash_ph_outside",
          )
        }}
      </ContextMessage>
    </div>
    <section
      v-if="state.sparge && spargeVolumes"
      class="sparge-progress"
      :aria-labelledby="`${id}-sparge-title`"
      :aria-describedby="`${id}-sparge-reference`"
    >
      <div class="sparge-line">
        <h4 :id="`${id}-sparge-title`">{{ i18n.t("brew.fields.sparge_water_volume") }}</h4>
        <span :id="`${id}-sparge-reference`" class="sparge-secondary sparge-end">
          {{
            i18n.t("brew.messages.sparge_reference", {
              temperature: display.quantity({ value: 20, unit: "C" }) ?? "",
            })
          }}
        </span>
      </div>
      <MetricGrid>
        <MetricCard :label="i18n.t('brew.fields.sparge_added')">
          <span class="sparge-total">
            <strong>{{ spargeVolumes.actual }}</strong
            ><span class="sparge-secondary">/ {{ spargeVolumes.planned }}</span>
          </span>
        </MetricCard>
        <MetricCard
          class="sparge-remaining"
          :label="i18n.t('brew.fields.sparge_water_remaining')"
          :value="spargeVolumes.remaining"
        />
      </MetricGrid>
      <div
        v-if="spargeFill"
        :key="state.batch_id"
        class="sparge-track"
        role="progressbar"
        :aria-label="i18n.t('brew.fields.sparge_water_added')"
        :aria-valuemax="spargeFill.max"
        :aria-valuenow="spargeFill.value"
      >
        <div class="sparge-fill" :style="{ transform: `scaleX(${spargeFill.fraction})` }"></div>
      </div>
    </section>
    <ContextMessage v-if="state.kettle_cooling" severity="info">
      {{ i18n.t("brew.hop_refinement.cooling") }}
    </ContextMessage>
    <BrewCooling v-if="state.stage === 'cooling'" :state="state" />
    <MetricGrid v-if="kettle" class="kettle">
      <MetricCard :label="i18n.t('brew.measurements.density.title')">
        <s v-if="kettle.densityStale">{{ kettle.density }}</s
        ><span v-else>{{ kettle.density }}</span>
      </MetricCard>
      <MetricCard :label="i18n.t('brew.messages.kettle_gravity_target')" :value="kettle.target" />
      <MetricCard
        :label="
          i18n.t(kettle.hot ? 'brew.messages.hot_kettle_volume' : 'brew.messages.kettle_volume')
        "
        :accessible-label="
          kettle.hot ? i18n.t('brew.messages.hot_kettle_volume_accessible') : undefined
        "
        :value="(kettle.estimated ? '≈ ' : '') + kettle.volume"
      />
      <MetricCard
        :label="
          i18n.t(
            kettle.hot ? 'brew.messages.hot_target_volume' : 'brew.messages.kettle_volume_target',
          )
        "
        :accessible-label="
          kettle.hot ? i18n.t('brew.messages.hot_target_volume_accessible') : undefined
        "
        :value="kettle.planned"
      />
    </MetricGrid>
    <ContextMessage
      v-if="boilCorrection?.text"
      class="boil-correction"
      :severity="boilCorrection.diagnostic ? 'warning' : 'info'"
      :code="boilCorrection.diagnostic?.code"
      :description="boilCorrection.diagnostic?.description"
      inline
    >
      {{ boilCorrection.text }}
      {{ boilCorrection.loss }}
      {{ boilCorrection.verify ? i18n.t("brew.messages.boil_down_verify") : "" }}
    </ContextMessage>
    <ContextMessage
      v-if="boilCorrection?.hops"
      class="boil-correction-hops"
      severity="warning"
      inline
    >
      {{ i18n.t("brew.messages.boil_down_hops") }}
    </ContextMessage>
    <MetricGrid v-if="state.stage === 'transfer'" class="transfer-summary">
      <MetricCard
        :label="i18n.t('brew.fields.total_transfer_volume')"
        :value="state.transferred_l === null ? '—' : display.volumeAtReference(state.transferred_l)"
      >
        <template v-if="state.planned_transfer_l !== undefined" #hint>
          {{ i18n.t("brew.report.plan") }} ·
          {{ display.volumeAtReference(state.planned_transfer_l) }}
        </template>
      </MetricCard>
      <MetricCard
        :label="i18n.t('brew.fields.residual_volume')"
        :value="state.residual_l === null ? '—' : display.volumeAtReference(state.residual_l)"
      />
    </MetricGrid>
    <ol v-if="anchors.length" class="operations transfer-operations">
      <li v-for="(row, index) in anchors" :key="row.entry.id" class="transfer-operation">
        <header>
          <strong>{{ row.portion_label ?? row.entry.name ?? transferLabel(index) }}</strong>
          <time :datetime="row.entry.occurred_at">{{
            display.eventTime(row.entry.occurred_at)
          }}</time>
        </header>
        <MetricGrid>
          <MetricCard
            :label="i18n.t('brew.measurements.volume.title')"
            :value="
              display.measurement(
                (row.entry.type === 'transfer' ? row.entry.volume?.volume : undefined) ??
                  row.entry.measured_volume,
              )
            "
          />
          <MetricCard
            :label="i18n.t('brew.measurements.temperature.title')"
            :value="
              display.measurement(
                (row.entry.type === 'transfer' ? row.entry.volume?.temperature : undefined) ??
                  row.entry.temperature,
              )
            "
          />
        </MetricGrid>
        <BrewAdditionRow
          v-if="row.entry.yeast_index !== undefined"
          kind="culture"
          :label="row.yeast_name ?? (i18n.t('brew.journal.fields.yeast_unpitched') || '')"
          :detail="
            row.entry.yeast_occurred_at ? display.eventTime(row.entry.yeast_occurred_at) : undefined
          "
          :pressed="row.entry.yeast_index !== null"
          :accessible-label="`${yeastAnchorLabel(row, index)} · ${row.yeast_name ?? i18n.t('brew.journal.fields.yeast_unpitched')}`"
          :pending="inFlight === row.entry.id"
          :disabled="disabled || !yeastCommand"
          @toggle="toggleYeast(row, yeastAnchorLabel(row, index))"
        />
        <FermentationAction :batch-id="state.batch_id" :link="row.entry" :data="fermentationData" />
        <ContextMessage
          v-if="row.entry.yeast_index == null && transferYeastBlocker"
          code="record_transfer_yeast"
          severity="warning"
          inline
          quiet
          :description="warningDescription(i18n, transferYeastBlocker)"
          >{{ transferYeastBlocker }}</ContextMessage
        >
      </li>
    </ol>

    <div v-if="!draft && state.stage === 'preparation' && state.stage_program" class="operations">
      <p class="readiness-count" role="status">
        {{
          i18n.t("brew.preparation.ready", {
            ready: readiness.filter((row) => row.fact).length,
            total: readiness.length,
          })
        }}
      </p>
      <BrewReadinessGroup
        v-for="row in readiness"
        :key="row.name"
        :label="display.command(state.stage, row.name)"
        :checked="Boolean(row.fact)"
        :pending="inFlight === row.name"
        :disabled="disabled || (row.fact !== undefined && !row.fact.can_delete)"
        :status="i18n.t('ui.states.loading')"
        @toggle="toggleOperation(row)"
      >
        <BrewProgram
          :program="state.stage_program"
          :section="row.section"
          :time-zone="state.time_zone"
        />
      </BrewReadinessGroup>
    </div>
    <BrewProgram
      v-if="
        state.stage_program && (state.stage === 'mash_water_heating' || state.stage === 'mashing')
      "
      :program="state.stage_program"
      :mash-notes="state.stage === 'mashing' ? state.recipe_notes : undefined"
      :section="state.stage === 'mash_water_heating' ? 'heating' : undefined"
      :time-zone="state.time_zone"
    />
    <div
      v-if="!draft && operations.length && !(state.stage === 'preparation' && state.stage_program)"
      class="operations"
    >
      <BrewOperationRow
        v-for="row in operations"
        :key="row.name"
        :label="display.command(state.stage, row.name)"
        :accessible-label="
          row.name === 'insert_chiller' && chillerSchedule
            ? `${display.command(state.stage, row.name)} · ${chillerSchedule.accessible}`
            : undefined
        "
        :pressed="Boolean(row.fact)"
        :pending="inFlight === row.name"
        :disabled="disabled || (row.fact !== undefined && !row.fact.can_delete)"
        :status="i18n.t('ui.states.loading')"
        @toggle="toggleOperation(row)"
      >
        {{ display.command(state.stage, row.name) }}
        <span
          class="operation-detail"
          v-for="({ key, args }, index) in row.command?.hints"
          :key="index"
        >
          {{ display.hint(key, args) }}
        </span>
        <span v-if="row.name === 'insert_chiller' && chillerSchedule" class="operation-detail">
          {{ chillerSchedule.text }}
        </span>
        <span
          v-for="(rowTiming, index) in row.name === 'insert_chiller' && chillerSchedule
            ? []
            : row.command?.timing"
          :key="'timing-' + index"
          class="operation-detail"
        >
          {{ row.command && display.timing(row.command, rowTiming) }}
          <template
            v-if="rowTiming.due_at && row.command && display.timing(row.command, rowTiming)"
          >
            ·
          </template>
          <time v-if="rowTiming.due_at" :datetime="rowTiming.due_at">{{
            display.plannedTime(rowTiming.due_at)
          }}</time>
        </span>
      </BrewOperationRow>
    </div>
    <BrewAdditions
      v-if="!draft && additions.length"
      class="operations"
      :rows="additions"
      :display="display"
      :pending="inFlight"
      :disabled="disabled"
      @toggle="toggleAddition"
    />
    <template v-if="!draft">
      <ContextMessage
        v-for="hint in manualHints"
        :key="`${hint.position.array}:${hint.position.index}`"
        :severity="hint.preparation || hint.missing_operation ? 'warning' : 'info'"
      >
        <strong>{{ hint.position.name }} · {{ display.quantity(hint.position.amount) }}</strong>
        <div>
          {{
            hint.phase
              ? display.stage(hint.phase === "mash" ? "mashing" : hint.phase)
              : hint.timing.use === "add_to_fermentation" || hint.timing.use === "add_to_package"
                ? i18n.t(`recipe.composition.${hint.timing.use}`)
                : i18n.t("brew.preparation.manual_unknown_phase")
          }}
          <template v-if="display.authorCondition(hint.timing, hint.phase)">
            · {{ display.authorCondition(hint.timing, hint.phase) }}
          </template>
        </div>
        <div v-if="hint.phase_reason === 'incompatible_phase'">
          {{
            hint.phase === "mash" && hint.timing.step !== undefined
              ? i18n.t("brew.preparation.manual_incompatible_mash_step")
              : i18n.t("brew.preparation.manual_incompatible_phase")
          }}
        </div>
        <div v-else-if="hint.missing_operation">
          {{ i18n.t("brew.preparation.manual_operation") }}
        </div>
        <div v-if="display.interpretedMash(hint.timing, hint.phase)">
          {{ display.interpretedMash(hint.timing, hint.phase) }}
        </div>
        <div v-if="hint.preparation">{{ i18n.t("brew.preparation.manual_grain") }}</div>
      </ContextMessage>
    </template>
    <BrewMeasurements :state="state" />
    <ExpandableSection :open="Boolean(draft)" animate swap>
      <template v-if="draft">
        <h4 ref="draftHeading" tabindex="-1">
          {{
            draft.row && (destinations.length > 1 || draft.action.action_type === "wort_transfer")
              ? rowTitle(draft.row, draft.stage)
              : display.command(draft.stage, draft.action.name)
          }}
          <template v-if="draft.transfer"> · {{ draft.transfer.label }}</template>
        </h4>
        <template v-if="destinations.length > 1">
          <ha-radio-group
            v-if="draft.useRadio"
            class="measurement-destination"
            :label="i18n.t('brew.measurement_actions.destination')"
            orientation="vertical"
            :value.prop="draft.action.name"
            :disabled.prop="disabledDraft"
            @change="selectDestination($event.currentTarget.value)"
          >
            <ha-radio-option v-for="action in destinations" :key="action.name" :value="action.name">
              {{ destinationTitle(action, draft.stage) }}
            </ha-radio-option>
          </ha-radio-group>
          <!-- ha-native-allow select | T15 fallback when ha-radio-group is unavailable at open. draft.useRadio keeps this branch until close -->
          <select
            v-else
            class="measurement-destination"
            :aria-label="i18n.t('brew.measurement_actions.destination')"
            :value="draft.action.name"
            :disabled="disabledDraft"
            @change="selectDestination(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="action in destinations" :key="action.name" :value="action.name">
              {{ destinationTitle(action, draft.stage) }}
            </option>
          </select>
        </template>
        <BrewFormContext retain-on-disconnect v-slot="{ hass }">
          <BreweryForm
            :key="draft.action.name"
            ref="draftForm"
            :definition="draft.action.form"
            disable-invalid
            :sample="draft.action.parameters.metric === 'sample'"
            :acid="draft.action.action_type === 'acid_addition'"
            :initial-draft="draft.inputs && (draft.inputs.get(draft.action.name) ?? emptyFormDraft)"
            @draft-change="saveDraftInput"
            :hass="hass"
            :i18n="i18n"
            :pending="pending"
            :errors="
              failure?.path && failure.fieldMessageKey
                ? { [failure.path]: failure.fieldMessageKey }
                : undefined
            "
            @change="failure = undefined"
            @number-text-change="failure = undefined"
            :confirm-disabled="!canBrew || !live || draft.revision !== state.revision"
            @confirm="submitDraft"
            @cancel="cancelDraft"
          />
        </BrewFormContext>
        <p v-if="draft.revision !== state.revision" role="status">
          {{ i18n.t("brew.messages.revision_conflict") }}
        </p>
      </template>
      <div class="commands">
        <template v-for="{ key, row, refinement } in orderedRows" :key="key">
          <BrewActionRow
            v-if="row && !draft"
            :id="commandRowId(row.key)"
            :label="rowTitle(row)"
            :accessible-label="
              row.portion
                ? i18n.t('brew.messages.volume_at_reference', {
                    volume: rowTitle(row) ?? '',
                    temperature: display.quantity(row.portion.temperature) ?? '',
                  })
                : undefined
            "
            :icon="actionIcon(row.actions[0])"
            :details="rowDetails(row)"
            :temperature="row.portion && display.quantity(row.portion.temperature)"
            :sparge="row.sparge"
            :can-brew="canBrew"
            :disabled="disabled || !row.actions.some(availableAction)"
            :pending="row.actions.some(({ name }) => name === inFlight)"
            :indicator="!row.actions[0].form.schema.length"
            @activate="openRow(row, $event.currentTarget)"
          />
          <BrewHopRefinement
            v-else-if="!row"
            class="refinement-command"
            :offered="Boolean(refinement)"
            :hidden="Boolean(draft)"
            :state="state"
            :live="live"
            :disabled="disabled"
            :mutate="mutate"
            :read-snapshot="readSnapshot"
            :stage-focus="() => stageHeading"
          />
          <BrewGravityRaise
            v-if="row?.actions[0].action_type === 'top_up_water' && !draft && canBrew"
            :state="state"
            :parameters="row.actions[0].parameters"
            :enabled="!disabled && availableAction(row.actions[0])"
          />
        </template>
      </div>
    </ExpandableSection>
    <ha-alert
      v-if="failure && !failure.fieldMessageKey && !confirmation"
      alert-type="error"
      role="alert"
    >
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <div v-if="!draft" class="transition-actions">
      <div v-if="canBrew" class="transitions">
        <ha-select
          v-if="finishWater && waterCompositionControl === 'ready'"
          :label.prop="i18n.translateDynamic('carbonation.water_composition')"
          :options.prop="waterCompositionOptions"
          :value.prop="waterComposition"
          :disabled.prop="disabled"
          @selected="
            typeof $event.detail.value === 'string' && (waterComposition = $event.detail.value)
          "
        />
        <div v-for="command in primaryTransitions" :key="command.name" class="transition">
          <ContextMessage
            v-for="reason in visibleTransitionReasons(command)"
            :key="reason.code"
            :code="reason.code"
            severity="warning"
            inline
            quiet
            :description="warningDescription(i18n, reason.text)"
            >{{ reason.text }}</ContextMessage
          >
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            appearance="filled"
            variant="brand"
            v-describe="
              transitionReasons(command)
                .map(({ text }) => text)
                .join('. ')
            "
            :disabled="
              disabled ||
              Boolean(command.blocking_actions?.length) ||
              (command.name === 'finish_water' && waterCompositionControl !== 'ready')
            "
            :aria-busy="inFlight === command.name"
            @click="choose(command, $event.currentTarget)"
          >
            {{ title(command) }}
            <span slot="end" class="command-indicator" aria-hidden="true">
              <ha-spinner v-if="showCommand && inFlight === command.name" />
              <ha-icon v-else icon="mdi:arrow-right" />
            </span>
          </ha-button>
        </div>
      </div>
      <MoreActions
        :disabled="blocked"
        :pending="cancelPending"
        :opening="opening?.name === 'journal' || opening?.name === 'report'"
        @select="selectMoreAction"
      >
        <ha-dropdown-item v-if="canBrew && note" value="note" :disabled="disabled">
          {{ title(note) }}
        </ha-dropdown-item>
        <ha-dropdown-item v-if="live" value="report" :disabled="blocked">
          {{ i18n.t("brew.actions.open_report") }}
        </ha-dropdown-item>
        <ha-dropdown-item value="journal" :disabled="blocked">
          {{ i18n.t("brew.actions.open_journal") }}
        </ha-dropdown-item>
        <template v-if="canBrew && cancelTransition" #danger>
          <ha-dropdown-item value="cancel" variant="danger" :disabled="disabled">
            <ha-icon slot="icon" icon="mdi:cancel" aria-hidden="true" />
            {{ title(cancelTransition) }}
          </ha-dropdown-item>
        </template>
      </MoreActions>
    </div>
  </div>
</template>

<style scoped>
.commands {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: var(--ha-space-2, 8px);
}
.refinement-command {
  grid-column: 1 / -1;
}
.brew-controls,
.operations,
.transitions {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.transfer-operations {
  margin: 0;
  padding: 0;
  list-style: none;
}
.heat-summary,
.kettle,
.mash-ph :deep(.metric-grid),
.sparge-progress :deep(.metric-grid),
.transfer-summary,
.transfer-operation :deep(.metric-grid) {
  margin: 0;
}
.transfer-operation {
  display: grid;
  gap: var(--ha-space-2, 8px);
  min-width: 0;
  padding: var(--ha-space-2, 8px);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  overflow-wrap: anywhere;
}
.transfer-operation header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--ha-space-1, 4px) var(--ha-space-3, 12px);
}
.transfer-operation time {
  color: var(--secondary-text-color);
  font-variant-numeric: tabular-nums;
}
.stage {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--ha-space-2, 8px);
}
.stage h3 {
  margin: 0;
}
.stage time {
  margin-inline-start: auto;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.mash-ph {
  display: grid;
  gap: var(--ha-space-1, 4px);
}
.readiness-count {
  margin: 0;
}
.operation-detail {
  display: block;
  color: var(--secondary-text-color);
}
.transition-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: var(--ha-space-2, 8px);
}
.transition {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.transition ha-button {
  width: 100%;
}
.measurement-destination {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-width: 0;
  overflow-wrap: anywhere;
}
/* Keep the label referenced by the radio group's internal aria-labelledby. */
ha-radio-group.measurement-destination::part(form-control-label) {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
select.measurement-destination {
  display: block;
  width: 100%;
  max-width: 100%;
  min-height: 44px;
  font: inherit;
}
.command-indicator {
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
}
ha-button ha-spinner {
  --ha-spinner-size: 24px;
}
.sparge-progress {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-width: 0;
  overflow-wrap: anywhere;
}
.sparge-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--ha-space-2, 8px);
}
.sparge-line h4 {
  margin: 0;
}
.sparge-total strong {
  font-size: inherit;
}
.sparge-secondary {
  color: var(--secondary-text-color);
}
.sparge-end {
  margin-inline-start: auto;
  text-align: end;
}
.sparge-track {
  block-size: 0.5rem;
  overflow: hidden;
  border-radius: var(--ha-border-radius-sm, 4px);
  background: var(--divider-color);
}
.sparge-fill {
  block-size: 100%;
  background: var(--primary-color);
  transform-origin: left center;
  transition: transform 250ms ease-out;
}
.sparge-fill:dir(rtl) {
  transform-origin: right center;
}
@media (prefers-reduced-motion: reduce) {
  .sparge-fill {
    transition: none;
  }
}
</style>
