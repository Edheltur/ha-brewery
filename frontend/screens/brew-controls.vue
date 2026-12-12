<script setup lang="ts">
import { computed, shallowRef, useTemplateRef, watch } from "vue";
import { forwardHaptic } from "../ha-haptic";
import BrewMeasurements from "./brew-measurements.vue";
import BrewOperationRow from "./brew-operation-row.vue";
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
  elapsed?: number;
  externalPending: boolean;
  refresh: () => void;
  mutate: (request: BrewRequest) => Promise<BrewMutation>;
}>();
const { hass, i18n } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, hass.value!, props.state.time_zone));
const surface = useTemplateRef<HTMLElement>("surface");
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const inFlight = shallowRef<string>();
const pending = computed(() => inFlight.value !== undefined);
const appearance = computed(() => stageAppearance(props.state.stage));
const stageColor = computed(() =>
  hass.value?.themes?.darkMode ? appearance.value?.dark : appearance.value?.light,
);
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
      command.action_type !== "note",
  ),
);
const auxiliaryCommands = computed(() =>
  props.state.commands.filter(
    (command) => command.kind === "action" && command.action_type === "note",
  ),
);
const cancelTransition = computed(() =>
  props.state.commands.find(
    (command) => command.kind === "transition" && command.to === "cancelled",
  ),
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
const draft = shallowRef<{ stage: string; revision: number; action: BrewAction }>();
const confirmation = shallowRef<{
  stage: string;
  revision: number;
  name: string;
  skipped: string[];
  cancelling?: boolean;
}>();
const failure = shallowRef<{ message?: string; path?: string }>();
const blocked = computed(() => pending.value || Boolean(draft.value || confirmation.value));
const disabled = computed(
  () => blocked.value || props.externalPending || !props.live || !hass.value?.user?.is_admin,
);
watch(
  [confirmation, pending],
  ([value, saving]) => {
    if (!value) {
      dialog.value?.close();
      return;
    }
    if (saving || !dialog.value || dialog.value.open) return;
    dialog.value.showModal();
    dialog.value.querySelector<HTMLButtonElement>(".dialog-cancel")?.focus();
    if (!value.cancelling && props.live && props.state.revision === value.revision)
      forwardHaptic(surface.value, "warning");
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
) {
  if (pending.value || props.externalPending || !props.live || !hass.value?.user?.is_admin) return;
  inFlight.value = name;
  failure.value = undefined;
  const haptic = feedback ?? commandFeedback(command);
  try {
    const result = await props.mutate(request);
    if (result.outcome === "confirmation_required") {
      confirmation.value = {
        stage: result.state.stage,
        revision: request.expected_revision,
        name,
        skipped: result.skipped_actions,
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

function execute(command: BrewCommand, revision: number, values?: FormValues, confirming = false) {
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
  );
}

function choose(command: BrewCommand) {
  if (disabled.value || (command.kind === "transition" && command.blocking_actions?.length)) return;
  failure.value = undefined;
  if (command.kind === "transition" && command.to === "cancelled") {
    confirmation.value = {
      stage: props.state.stage,
      revision: props.state.revision,
      name: command.name,
      skipped: [],
      cancelling: true,
    };
  } else if (command.kind === "action" && command.form.schema.length) {
    draft.value = { stage: props.state.stage, revision: props.state.revision, action: command };
  } else void execute(command, props.state.revision);
}

function confirmTransition() {
  const current = confirmation.value;
  if (!current || props.state.revision !== current.revision) return;
  const command = props.state.commands.find(({ name }) => name === current.name);
  if (!command || command.kind !== "transition" || command.blocking_actions?.length) return;
  void execute(command, current.revision, undefined, !current.cancelling);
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
      <time v-if="elapsed !== undefined" :aria-label="i18n.t('brew.fields.elapsed_duration')">
        {{ display.timer(elapsed) }}
      </time>
    </header>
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
    <p v-if="state.transferred_l !== null">
      {{ i18n.t("brew.fields.total_transfer_volume") }} ·
      {{ display.volumeAtReference(state.transferred_l) }}
    </p>
    <p v-if="state.residual_l !== null">
      {{ i18n.t("brew.fields.residual_volume") }} ·
      {{ display.volumeAtReference(state.residual_l) }}
    </p>

    <template v-if="draft && hass">
      <h4>{{ display.command(draft.stage, draft.action.name) }}</h4>
      <BreweryForm
        :definition="draft.action.form"
        :hass="hass"
        :i18n="i18n"
        :pending="pending"
        :confirm-disabled="!live || draft.revision !== state.revision"
        @confirm="
          (values) =>
            draft &&
            draft.revision === state.revision &&
            execute(draft.action, draft.revision, values)
        "
        @cancel="
          draft = undefined;
          failure = undefined;
        "
      />
      <p v-if="draft.revision !== state.revision" role="status">
        {{ i18n.t("brew.messages.revision_conflict") }}
      </p>
    </template>
    <dialog
      ref="dialog"
      :aria-label="
        confirmation?.cancelling
          ? display.command(confirmation.stage, confirmation.name)
          : i18n.t('process.stage_exit.title')
      "
      @cancel.prevent="!pending && (confirmation = undefined)"
    >
      <template v-if="confirmation">
        <h4>
          {{
            confirmation.cancelling
              ? display.command(confirmation.stage, confirmation.name)
              : i18n.t("process.stage_exit.title")
          }}
        </h4>
        <p>
          {{
            i18n.t(
              confirmation.cancelling
                ? "brew.messages.cancel_question"
                : "process.stage_exit.warning",
            )
          }}
        </p>
        <ul v-if="confirmation.skipped.length">
          <li v-for="name in confirmation.skipped" :key="name">
            {{ display.command(confirmation.stage, name) }}
          </li>
        </ul>
        <div class="dialog-actions">
          <button
            type="button"
            class="dialog-cancel"
            autofocus
            :disabled="pending"
            @click="confirmation = undefined"
          >
            {{ i18n.t("ui.actions.cancel") }}
          </button>
          <ha-button
            :disabled="pending || !live || state.revision !== confirmation.revision"
            @click="confirmTransition"
          >
            {{
              confirmation.cancelling
                ? display.command(confirmation.stage, confirmation.name)
                : i18n.t("process.stage_exit.confirm")
            }}
          </ha-button>
        </div>
        <p v-if="failure" role="alert">
          {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
        </p>
        <p v-if="state.revision !== confirmation.revision" role="status">
          {{ i18n.t("brew.messages.revision_conflict") }}
        </p>
      </template>
    </dialog>
    <div v-if="!draft && operations.length" class="operations">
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
          <time v-if="rowTiming.due_at" :datetime="rowTiming.due_at">{{
            display.time(rowTiming.due_at)
          }}</time>
        </span>
      </BrewOperationRow>
    </div>
    <BrewMeasurements :state="state" />
    <div v-if="!draft && secondaryCommands.length" class="commands">
      <div v-for="command in secondaryCommands" :key="command.name" class="command">
        <ha-button
          v-if="hass?.user?.is_admin"
          appearance="outlined"
          :disabled="disabled"
          @click="choose(command)"
        >
          <ha-icon
            v-if="actionIcon(command)"
            :icon="actionIcon(command)!"
            slot="start"
            aria-hidden="true"
          />
          {{ title(command) }}
          <ha-spinner v-if="inFlight === command.name" slot="end" aria-hidden="true" />
        </ha-button>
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
        <p v-if="typeof command.parameters.density_unavailable === 'string'" role="status">
          {{ i18n.translateOptional(`ui.density.${command.parameters.density_unavailable}`) }}
        </p>
        <p v-for="(row, index) in command.timing" :key="index">
          <span v-if="display.timing(command, row)">{{ display.timing(command, row) }} · </span>
          <time v-if="row.due_at" :datetime="row.due_at">{{ display.time(row.due_at) }}</time>
          <span v-else-if="!row.timing">{{ i18n.t("process.timing.unscheduled") }}</span>
        </p>
      </div>
    </div>
    <ha-alert v-if="failure && !confirmation" alert-type="error" role="alert">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <div v-if="!draft" class="auxiliary">
      <ha-button
        v-for="command in auxiliaryCommands"
        v-show="hass?.user?.is_admin"
        :key="command.name"
        appearance="plain"
        :disabled="disabled"
        @click="choose(command)"
        ><ha-icon slot="start" icon="mdi:note-text" aria-hidden="true" />{{
          title(command)
        }}</ha-button
      >
      <slot />
      <details v-if="cancelTransition && hass?.user?.is_admin">
        <summary>{{ i18n.t("brew.messages.more_actions") }}</summary>
        <ha-button appearance="plain" :disabled="disabled" @click="choose(cancelTransition)">{{
          title(cancelTransition)
        }}</ha-button>
      </details>
    </div>
    <div v-if="!draft && primaryTransitions.length && hass?.user?.is_admin" class="transitions">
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
          @click="choose(command)"
        >
          {{ title(command) }}
          <ha-icon
            v-if="inFlight !== command.name"
            slot="end"
            icon="mdi:arrow-right"
            aria-hidden="true"
          />
          <ha-spinner v-else slot="end" aria-hidden="true" />
        </ha-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.commands {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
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
.operation-detail {
  display: block;
  color: var(--secondary-text-color);
}
.auxiliary,
.dialog-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.auxiliary summary {
  display: list-item;
  min-height: 48px;
  align-content: center;
  cursor: pointer;
}
.transition ha-button {
  width: 100%;
}
dialog {
  max-inline-size: min(28rem, calc(100% - 32px));
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius, 12px);
  background: var(--card-background-color, Canvas);
  color: var(--primary-text-color, CanvasText);
}
.dialog-cancel {
  min-height: 48px;
  padding-inline: 12px;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius, 12px);
}
dialog::backdrop {
  background: rgb(0 0 0 / 48%);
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
