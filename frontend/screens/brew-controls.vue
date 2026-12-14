<script setup lang="ts">
import { computed, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import {
  actionFocusAvailable,
  confirmBrewTransition,
  restoreDeletionFocus,
} from "../ha-confirm-deletion";
import { forwardHaptic } from "../ha-haptic";
import BrewAdditionRow from "./brew-addition-row.vue";
import BrewAdditions from "./brew-additions.vue";
import BrewClock from "./brew-clock.vue";
import MoreActions from "./more-actions.vue";
import BrewFormContext from "./brew-form-context.vue";
import BrewCooling from "./brew-cooling.vue";
import BrewMeasurements from "./brew-measurements.vue";
import BrewOperationRow from "./brew-operation-row.vue";
import BrewProgram from "./brew-program.vue";
import BrewReadinessGroup from "./brew-readiness-group.vue";
import { stageAppearance } from "./brew-stage-appearance";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormValues } from "../forms/models.jsonschema";
import { breweryWsError, wsErrorCode } from "../websocket/home-assistant";
import type { BrewState } from "../websocket/models.jsonschema";
import { brewDisplay, isTemperedVolume, type BrewAction, type BrewCommand } from "./brew-display";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

const props = defineProps<{
  state: BrewState;
  live: boolean;
  refresh: () => void;
  mutate: (request: BrewRequest) => Promise<BrewMutation>;
}>();
const { hass, i18n, formatting, dark, admin } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.state.time_zone));
const emit = defineEmits<{ openReport: []; openJournal: [] }>();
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
const kettle = computed(() => {
  const values = secondaryCommands.value.find((command) => command.action_type === "top_up_water")
    ?.parameters.kettle;
  if (!values || typeof values !== "object") return undefined;
  const sg = (value: unknown) =>
    typeof value === "number" ? display.value.quantity({ value, unit: "sg" }) : "—";
  return {
    density: sg("density_sg" in values ? values.density_sg : null),
    densityStale: "density_stale" in values && values.density_stale === true,
    target: sg("target_sg" in values ? values.target_sg : null),
    volume:
      "volume_l" in values && typeof values.volume_l === "number"
        ? display.value.volumeAtReference(values.volume_l)
        : "—",
    estimated: "volume_estimated" in values && values.volume_estimated === true,
  };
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
const operationCommands = shallowRef(new Map<string, BrewAction | undefined>());
const operations = computed(() => {
  const available = new Set(props.state.commands.map(({ name }) => name));
  const finished = new Map(
    props.state.journal
      .findLast(({ stage }) => stage === props.state.stage)
      ?.entries.flatMap(({ entry, can_delete }) =>
        entry.type === "operation_completed"
          ? [[entry.action, { entry, can_delete }] as const]
          : [],
      ),
  );
  return [...operationCommands.value].flatMap(([name, command]) => {
    const fact = finished.get(name);
    return fact || available.has(name) ? [{ name, command, fact }] : [];
  });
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

watch(
  () => props.state,
  (state, previous) => {
    const rows =
      state.stage === previous?.stage && state.stage_started_at === previous.stage_started_at
        ? new Map(operationCommands.value)
        : new Map<string, BrewAction | undefined>();
    for (const { entry } of state.journal.findLast(({ stage }) => stage === state.stage)?.entries ??
      []) {
      if (entry.type === "operation_completed" && !rows.has(entry.action))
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
}>();
const draftPh = shallowRef<number>();
watch(
  draft,
  () => {
    draftPh.value = undefined;
  },
  { flush: "sync" },
);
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
function phStatus(value: number) {
  const target = props.state.mash_ph_target;
  if (!target) return undefined;
  return i18n.value.t(
    value >= target.lower && value <= target.upper
      ? "ui.planning.mash_ph_within"
      : "ui.planning.mash_ph_outside",
  );
}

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
const disabled = computed(() => blocked.value || !props.live || !admin.value);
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

function title(command: BrewCommand) {
  let amount: string | undefined;
  if (command.kind === "action") {
    const portion = command.parameters.volume;
    if (portion && typeof portion === "object" && "volume" in portion)
      amount = display.value.quantity(portion.volume, "spargeRemainder");
  }
  return display.value.command(props.state.stage, command.name, amount);
}

function actionIcon(command: BrewAction) {
  switch (command.action_type) {
    case "recipe_addition":
      if (command.parameters.ingredient_kind === "malt") return "mdi:barley";
      if (command.parameters.ingredient_kind === "hop") return "mdi:hops";
      return;
    case "measurement":
      return ["temperature", "volume", "mash_water_volume"].includes(
        String(command.parameters.metric),
      )
        ? "mdi:thermometer-water"
        : "mdi:flask-outline";
    case "portioned_addition":
    case "top_up_water":
      return "mdi:water-plus";
    case "acid_addition":
      return "mdi:eyedropper";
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
  if (pending.value || !props.live || !admin.value) return;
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
        draft.value = undefined;
        if (haptic) forwardHaptic(surface.value, haptic);
      } else {
        failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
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
      if (haptic) forwardHaptic(surface.value, "failure");
    } else {
      failure.value = { message: i18n.value.t("brew.messages.mutation_uncertain") };
      if (surface.value?.isConnected) props.refresh();
    }
  } finally {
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
      ...(values === undefined ? {} : { values }),
      ...(confirming ? { confirm_skips: true } : {}),
    },
    command.name,
    command,
    undefined,
    trigger,
  );
}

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
  if (!props.live || !admin.value || props.state.revision !== current.revision) {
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

const transfers = computed(
  () =>
    props.state.journal
      .find(({ stage }) => stage === "transfer")
      ?.entries.flatMap((row) =>
        row.entry.type === "transfer" ? [{ ...row, entry: row.entry }] : [],
      ) ?? [],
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

function toggleYeast(row: (typeof transfers.value)[number], label: string) {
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
  if (!current || current.revision !== props.state.revision) return;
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
</script>

<template>
  <div ref="surface" class="brew-controls" :aria-busy="!live">
    <header class="stage" :style="{ color: stageColor }">
      <ha-icon v-if="appearance" :icon="appearance.icon" aria-hidden="true" />
      <h3>{{ display.stage(state.stage) }}</h3>
      <BrewClock v-slot="{ elapsed }">
        <time v-if="elapsed !== undefined" :aria-label="i18n.t('brew.fields.elapsed_duration')">
          {{ display.timer(elapsed) }}
        </time>
      </BrewClock>
    </header>
    <div v-if="state.stage === 'mashing'">
      <p>
        {{ i18n.t("ui.planning.mash_ph_target") }} ·
        {{
          state.mash_ph_target
            ? `${phNumber(state.mash_ph_target.lower)}–${phNumber(state.mash_ph_target.upper)}`
            : i18n.t("ui.planning.unknown")
        }}
      </p>
      <p>
        {{ i18n.t("ui.planning.latest_mash_ph") }} ·
        {{ latestMashPh ? phNumber(latestMashPh.value) : i18n.t("ui.states.no_data") }}
        <BrewClock v-if="latestMashPh" v-slot="{ elapsed }">
          · {{ i18n.t("ui.planning.mash_ph_age", { age: mashPhAge(latestMashPh.time, elapsed) }) }}
        </BrewClock>
        <template v-if="latestMashPh && state.mash_ph_target">
          · {{ phStatus(latestMashPh.value) }}
        </template>
      </p>
    </div>
    <div v-if="state.sparge">
      <p>
        {{
          i18n.t("brew.messages.sparge_progress", {
            actual: display.volumeAtReference(state.sparge.added_l, "calculatedWater") ?? "",
            planned: display.volumeAtReference(state.sparge.planned_l, "calculatedWater") ?? "",
          })
        }}
      </p>
      <progress
        v-if="state.sparge.planned_l > 0"
        :aria-label="i18n.t('brew.fields.progress')"
        :max="state.sparge.planned_l"
        :value="state.sparge.added_l"
      />
    </div>
    <BrewCooling v-if="state.stage === 'cooling'" :state="state" />
    <dl v-if="kettle" class="kettle">
      <dt>{{ i18n.t("brew.measurements.density.title") }}</dt>
      <dd>
        <s v-if="kettle.densityStale">{{ kettle.density }}</s
        ><span v-else>{{ kettle.density }}</span>
      </dd>
      <dt>{{ i18n.t("brew.messages.kettle_gravity_target") }}</dt>
      <dd>{{ kettle.target }}</dd>
      <dt>{{ i18n.t("brew.messages.kettle_volume") }}</dt>
      <dd>{{ kettle.estimated ? "≈ " : "" }}{{ kettle.volume }}</dd>
      <dt>{{ i18n.t("brew.messages.kettle_volume_target") }}</dt>
      <dd>—</dd>
    </dl>
    <p v-if="state.sparge">
      {{ i18n.t("brew.fields.sparge_water_remaining") }} ·
      {{ display.volumeAtReference(state.sparge.remaining_l, "calculatedWater") }}
    </p>
    <template v-if="state.stage === 'transfer'">
      <dl class="kettle">
        <dt>{{ i18n.t("brew.fields.total_transfer_volume") }}</dt>
        <dd>
          {{ state.transferred_l === null ? "—" : display.volumeAtReference(state.transferred_l) }}
        </dd>
        <template v-if="state.planned_transfer_l !== undefined">
          <dt>{{ i18n.t("brew.report.plan") }}</dt>
          <dd>{{ display.volumeAtReference(state.planned_transfer_l) }}</dd>
        </template>
        <dt>{{ i18n.t("brew.fields.residual_volume") }}</dt>
        <dd>{{ state.residual_l === null ? "—" : display.volumeAtReference(state.residual_l) }}</dd>
      </dl>
      <ol v-if="transfers.length" class="operations">
        <li v-for="(row, index) in transfers" :key="row.entry.id">
          <span>
            {{ display.time(row.entry.occurred_at) }} ·
            {{ display.quantity(row.entry.volume?.volume ?? row.entry.measured_volume) || "—" }} ·
            {{ display.quantity(row.entry.volume?.temperature ?? row.entry.temperature) || "—" }}
          </span>
          <BrewAdditionRow
            v-if="row.entry.yeast_index !== undefined"
            icon="mdi:flask-outline"
            :label="row.yeast_name ?? (i18n.t('brew.journal.fields.yeast_unpitched') || '')"
            :detail="
              row.entry.yeast_occurred_at ? display.time(row.entry.yeast_occurred_at) : undefined
            "
            :pressed="row.entry.yeast_index !== null"
            :accessible-label="`${transferLabel(index)} · ${row.yeast_name ?? i18n.t('brew.journal.fields.yeast_unpitched')}`"
            :pending="inFlight === row.entry.id"
            :disabled="disabled || !yeastCommand"
            @toggle="toggleYeast(row, transferLabel(index))"
          />
        </li>
      </ol>
      <p v-else>{{ i18n.t("brew.journal.empty") }}</p>
    </template>

    <template v-if="draft">
      <h4>
        {{ display.command(draft.stage, draft.action.name) }}
        <template v-if="draft.transfer"> · {{ draft.transfer.label }}</template>
      </h4>
      <BrewFormContext v-slot="{ hass }">
        <BreweryForm
          :definition="draft.action.form"
          :hass="hass"
          :i18n="i18n"
          :pending="pending"
          :errors="
            failure?.path && failure.fieldMessageKey
              ? { [failure.path]: failure.fieldMessageKey }
              : undefined
          "
          @change="
            (_, values) => {
              failure = undefined;
              draftPh = typeof values.ph === 'number' ? values.ph : undefined;
            }
          "
          :confirm-disabled="!admin || !live || draft.revision !== state.revision"
          @confirm="submitDraft"
          @cancel="
            draft = undefined;
            failure = undefined;
          "
        >
          <template #before-field="{ fieldName }">
            <small
              v-if="
                fieldName === 'ph' &&
                draft.stage === 'mashing' &&
                draftPh !== undefined &&
                state.mash_ph_target
              "
            >
              {{ phStatus(draftPh) }}
            </small>
          </template>
        </BreweryForm>
      </BrewFormContext>
      <p v-if="draft.revision !== state.revision" role="status">
        {{ i18n.t("brew.messages.revision_conflict") }}
      </p>
    </template>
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
        <span
          v-for="(rowTiming, index) in row.command?.timing"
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
    <BrewMeasurements :state="state" />
    <div v-if="!draft && secondaryCommands.length" class="commands">
      <div v-for="command in secondaryCommands" :key="command.name" class="command">
        <ha-button
          v-if="admin"
          appearance="outlined"
          :disabled="disabled || Boolean(command.parameters.unavailable_reason)"
          :aria-busy="inFlight === command.name"
          @click="choose(command, $event.currentTarget)"
        >
          <ha-icon
            v-if="actionIcon(command)"
            :icon="actionIcon(command)!"
            slot="start"
            aria-hidden="true"
          />
          {{ title(command) }}
          <span
            v-if="!command.form.schema.length"
            slot="end"
            class="command-indicator"
            aria-hidden="true"
          >
            <ha-spinner v-if="inFlight === command.name" />
          </span>
        </ha-button>
        <p v-if="command.parameters.unavailable_reason === 'no_density_instruments'">
          {{ i18n.t("ui.density.no_density_instruments") }}
        </p>
        <p v-else-if="command.parameters.unavailable_reason === 'no_sample_instruments'">
          {{ i18n.t("brew.sample.no_instruments") }}
        </p>
        <p
          v-if="
            command.action_type === 'portioned_addition' &&
            isTemperedVolume(command.parameters.volume)
          "
        >
          {{ display.quantity(command.parameters.volume.temperature) }}
        </p>
        <p v-if="state.stage === 'lautering' && command.name === 'measure_pre_boil_sample'">
          {{ i18n.t("brew.messages.pre_boil_gravity_hint") }}
        </p>
        <p v-if="state.stage === 'lautering' && command.name === 'measure_start_volume'">
          {{ i18n.t("brew.messages.pre_boil_volume_hint") }}
        </p>
        <p v-for="({ key, args }, index) in command.hints" :key="index">
          {{ display.hint(key, args) }}
        </p>
        <p
          v-if="
            command.action_type === 'top_up_water' &&
            isTemperedVolume(command.parameters.recommended_top_up_volume)
          "
        >
          {{
            i18n.t("brew.messages.recommended_top_up", {
              amount:
                display.temperedVolume(
                  command.parameters.recommended_top_up_volume,
                  "calculatedWater",
                ) ?? "",
            })
          }}
        </p>
        <p
          v-else-if="
            command.action_type === 'top_up_water' && (kettle?.estimated || kettle?.densityStale)
          "
        >
          {{ i18n.t("brew.messages.missing_dilution_inputs") }}
        </p>
        <p v-if="typeof command.parameters.density_unavailable === 'string'" role="status">
          {{ i18n.translateOptional(`ui.density.${command.parameters.density_unavailable}`) }}
        </p>
        <p v-for="(row, index) in command.timing" :key="index">
          <span v-if="display.timing(command, row)"
            >{{ display.timing(command, row) }}<template v-if="row.due_at"> · </template></span
          >
          <time v-if="row.due_at" :datetime="row.due_at">{{
            display.plannedTime(row.due_at)
          }}</time>
          <span v-else-if="!row.timing">{{ i18n.t("process.timing.unscheduled") }}</span>
        </p>
      </div>
    </div>
    <ha-alert
      v-if="failure && !failure.fieldMessageKey && !confirmation"
      alert-type="error"
      role="alert"
    >
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <div v-if="!draft" class="transition-actions">
      <div v-if="admin" class="transitions">
        <div v-for="command in primaryTransitions" :key="command.name" class="transition">
          <p v-if="command.blocking_actions?.length" role="status">
            {{
              i18n.t("brew.messages.transition_blocked", {
                operations: command.blocking_actions
                  .map((name) => display.command(state.stage, name))
                  .join(", "),
              })
            }}
          </p>
          <ha-button
            appearance="filled"
            variant="brand"
            :disabled="disabled || Boolean(command.blocking_actions?.length)"
            :aria-busy="inFlight === command.name"
            @click="choose(command, $event.currentTarget)"
          >
            {{ title(command) }}
            <span slot="end" class="command-indicator" aria-hidden="true">
              <ha-spinner v-if="inFlight === command.name" />
              <ha-icon v-else icon="mdi:arrow-right" />
            </span>
          </ha-button>
        </div>
      </div>
      <MoreActions :disabled="blocked" :pending="cancelPending" @select="selectMoreAction">
        <ha-dropdown-item v-if="admin && note" value="note" :disabled="disabled">
          {{ title(note) }}
        </ha-dropdown-item>
        <ha-dropdown-item v-if="live" value="report" :disabled="blocked">
          {{ i18n.t("brew.actions.open_report") }}
        </ha-dropdown-item>
        <ha-dropdown-item value="journal" :disabled="blocked">
          {{ i18n.t("brew.actions.open_journal") }}
        </ha-dropdown-item>
        <template v-if="admin && cancelTransition">
          <hr />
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
.kettle {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px 12px;
}
.kettle dd {
  margin: 0;
  text-align: end;
}
.commands {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: 0.5rem;
}
.brew-controls,
.operations,
.transitions {
  display: grid;
  gap: 0.5rem;
}
.stage {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}
.stage h3 {
  margin: 0;
}
.stage time {
  margin-inline-start: auto;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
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
  gap: 0.5rem;
}
.transition-actions > ha-dropdown {
  grid-column: 2;
}
.command ha-button,
.transition ha-button {
  width: 100%;
  --ha-button-height: 44px;
}
.command ha-button::part(base),
.transition ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
.command ha-button::part(label),
.transition ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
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
.command {
  min-width: 0;
}
.command p {
  margin: 0.25rem 0;
}
progress {
  width: 100%;
}
</style>
