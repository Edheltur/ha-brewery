<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef } from "vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { confirmDeletion, restoreDeletionFocus } from "../ha-confirm-deletion";
import { breweryWsError, callBreweryWS } from "../websocket/home-assistant";
import type { BrewState, Commands } from "../websocket/models.jsonschema";
import { brewDisplay, type JournalEntry, type JournalStage } from "./brew-display";
import { planningTimestamp } from "./planning-date";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

const props = defineProps<{
  state: BrewState;
  live: boolean;
  elapsed?: number;
  mutate: (request: BrewRequest) => Promise<BrewMutation>;
}>();
const { hass, i18n } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, hass.value!, props.state.time_zone));
type HistoricalAction = Commands["brewery/brews/historical_actions"]["result"]["actions"][number];
type Anchor = { stage: string; revision: number; zone: string };
type Draft = Anchor &
  (
    | { kind: "edit"; row: JournalEntry; index: number }
    | { kind: "time"; form: FormDefinition; initial: string }
    | { kind: "choose"; occurredAt: string; actions: HistoricalAction[] }
    | { kind: "add"; occurredAt: string; action: HistoricalAction; form: FormDefinition }
  );
const draft = shallowRef<Draft>();
const pending = ref(false);
const confirming = ref(false);
const stale = computed(() => draft.value && draft.value.revision !== props.state.revision);
const blocked = computed(() => pending.value || confirming.value || Boolean(draft.value));
const failure = shallowRef<{ message?: string; path?: string }>();
const timeError = ref(false);
const expanded = ref<Record<string, boolean>>({});
const dialog = new AbortController();
onScopeDispose(() => dialog.abort());
defineExpose({ blocked });

const errors = computed(() =>
  timeError.value
    ? { occurred_at: i18n.value.t("brew.messages.invalid_local_time") ?? "" }
    : undefined,
);

function opening(stage: JournalStage) {
  return { stage: stage.stage, revision: props.state.revision, zone: props.state.time_zone };
}

function show(next: Draft, scroll = true) {
  failure.value = undefined;
  timeError.value = false;
  expanded.value[next.stage] = true;
  draft.value = next;
  if (scroll) void nextTick(() => editor.value?.scrollIntoView?.({ block: "nearest" }));
}
const editor = ref<HTMLElement>();
function setEditor(element: unknown) {
  if (element instanceof HTMLElement) editor.value = element;
}

function edit(stage: JournalStage, row: JournalEntry, index: number) {
  if (blocked.value || !props.live) return;
  show({ ...opening(stage), kind: "edit", row, index });
}

function startAdding(stage: JournalStage) {
  if (blocked.value || !props.live) return;
  const anchor = opening(stage);
  const local = new Intl.DateTimeFormat("sv-SE", {
    timeZone: anchor.zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const initial = stage.stage === props.state.stage ? props.state.observed_at : stage.entered_at;
  show({
    ...anchor,
    kind: "time",
    initial,
    form: {
      schema: [
        {
          name: "occurred_at",
          label_key: "brew.journal.fields.occurred_at",
          required: true,
          selector: { datetime: {} },
        },
      ],
      data: { occurred_at: local.format(new Date(initial)).replace(" ", "T") },
    },
  });
}

function cancel() {
  draft.value = undefined;
  timeError.value = false;
  failure.value = undefined;
}

function localTime(value: FormValues[string] | undefined, zone: string) {
  const resolved = typeof value === "string" ? planningTimestamp(value, zone) : undefined;
  timeError.value = resolved === undefined;
  return resolved;
}

async function lookup(values: FormValues) {
  const current = draft.value;
  const client = hass.value;
  if (current?.kind !== "time" || !client || pending.value || !props.live || stale.value) return;
  const resolved = localTime(values.occurred_at, current.zone);
  if (!resolved) return;
  const occurredAt = sameWallTime(values.occurred_at, current.form.data.occurred_at)
    ? current.initial
    : resolved;
  await run(async () => {
    const result = await callBreweryWS(client, {
      type: "brewery/brews/historical_actions",
      batch_id: props.state.batch_id,
      stage: current.stage,
      occurred_at: occurredAt,
    });
    if (result.revision !== current.revision || stale.value) {
      failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
      return;
    }
    show({ ...current, kind: "choose", occurredAt, actions: result.actions });
  });
}

function choose(action: HistoricalAction) {
  const current = draft.value;
  if (current?.kind !== "choose" || !props.live || stale.value) return;
  const { occurred_at: _, ...data } = action.form.data;
  show({
    ...current,
    kind: "add",
    action,
    form: {
      ...action.form,
      data,
      schema: action.form.schema.filter((field) => field.name !== "occurred_at"),
    },
  });
}

async function run(operation: () => Promise<void>) {
  pending.value = true;
  failure.value = undefined;
  try {
    await operation();
  } catch (error) {
    failure.value = await breweryWsError(hass.value, error);
  } finally {
    pending.value = false;
  }
}

function commit(request: BrewRequest) {
  return run(async () => {
    const result = await props.mutate(request);
    if (result.outcome === "applied") cancel();
    else failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
  });
}

function base(current: Anchor) {
  return { batch_id: props.state.batch_id, expected_revision: current.revision };
}

// datetime-local suppresses a trailing :00 even if the user left the field alone.
function sameWallTime(left: FormValues[string] | undefined, right: FormValues[string] | undefined) {
  const normalize = (value: FormValues[string] | undefined) =>
    typeof value === "string" && value.length === 16 ? value + ":00" : value;
  return normalize(left) === normalize(right);
}

function save(input: FormValues) {
  const current = draft.value;
  if (!current || pending.value || confirming.value || !props.live || stale.value) return;
  const { occurred_at, ...values } = input;
  if (current.kind === "edit") {
    const original = current.row.form.data.occurred_at;
    const changed = !sameWallTime(occurred_at, original);
    const instant = changed ? localTime(occurred_at, current.zone) : undefined;
    if (changed && !instant) return;
    void commit({
      type: "brewery/brews/correct_entry",
      ...base(current),
      entry_id: current.row.entry.id,
      ...(instant ? { occurred_at: instant } : {}),
      values,
    });
  } else if (current.kind === "add") {
    void commit({
      type: "brewery/brews/add_historical",
      ...base(current),
      stage: current.stage,
      action: current.action.name,
      occurred_at: current.occurredAt,
      values,
    });
  }
}

function remove(event: MouseEvent) {
  const current = draft.value;
  if (
    current?.kind !== "edit" ||
    !current.row.can_delete ||
    stale.value ||
    !props.live ||
    pending.value ||
    confirming.value ||
    !(event.currentTarget instanceof HTMLElement)
  )
    return;
  const trigger = event.currentTarget;
  confirming.value = true;
  confirmDeletion(trigger, {
    title: i18n.value.t("brew.journal.actions.delete_entry") ?? "",
    text: i18n.value.t("brew.journal.delete_question") ?? "",
    cancel: i18n.value.t("ui.actions.cancel") ?? "",
    confirm: i18n.value.t("brew.journal.actions.delete_entry") ?? "",
    signal: dialog.signal,
    accept: () => {
      if (!props.live || stale.value) return;
      void commit({
        type: "brewery/brews/delete_entry",
        ...base(current),
        entry_id: current.row.entry.id,
      });
    },
    closed: () => {
      confirming.value = false;
      void restoreDeletionFocus(trigger, () => draft.value === current);
    },
  });
}

function rows(stage: JournalStage) {
  const current = draft.value;
  if (
    current?.kind !== "edit" ||
    current.stage !== stage.stage ||
    stage.entries.some(({ entry }) => entry.id === current.row.entry.id)
  )
    return stage.entries;
  const retained = [...stage.entries];
  retained.splice(current.index, 0, current.row);
  return retained;
}

function label(row: JournalEntry) {
  const { entry } = row;
  const t = i18n.value.translateDynamic;
  if (entry.type === "transition") return display.value.stage(entry.to);
  if (entry.type === "operation_completed") return display.value.command(entry.stage, entry.action);
  if (entry.type === "measurement")
    return [
      t(`brew.measurements.${entry.metric}.title`),
      "checkpoint" in entry && entry.checkpoint
        ? t(`brew.checkpoints.${entry.checkpoint}.title`)
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  return t(`brew.journal.types.${entry.type}.title`);
}

function facts(row: JournalEntry) {
  const { entry } = row;
  const { quantity } = display.value;
  const t = i18n.value.translateDynamic;
  const volume = (v: { volume: unknown; temperature: unknown }) => [
    quantity(v.volume),
    quantity(v.temperature),
  ];
  switch (entry.type) {
    case "measurement":
      if ("volume" in entry.value) return volume(entry.value);
      return [
        quantity(entry.value),
        "temperature" in entry ? quantity(entry.temperature) : undefined,
        "instrument" in entry ? t(`instruments.${entry.instrument}.title`) : undefined,
        row.density && "sg" in row.density
          ? quantity({ value: row.density.sg, unit: "sg" })
          : undefined,
        row.density?.warning_key ? t(row.density.warning_key) : undefined,
        row.density && "reason_key" in row.density && row.density.reason_key
          ? t(row.density.reason_key)
          : undefined,
      ];
    case "transfer":
      return [...volume(entry.volume), entry.fermentation_device_id];
    case "sparge_water_added":
    case "top_up_water_added":
      return volume(entry.volume);
    case "boil_conditions":
      return [
        quantity({ value: entry.power_w, unit: "W" }),
        entry.lid_open === undefined
          ? undefined
          : t(`brew.journal.fields.lid_position_${entry.lid_open ? "open" : "closed"}`),
      ];
    case "ingredient_added":
      return entry.ingredient_kind === "acid"
        ? [t(`brew.acids.${entry.ingredient}.title`), quantity(entry.amount)]
        : [
            row.ingredient?.name,
            quantity(row.ingredient?.amount, "ingredientDose"),
            row.boil_seconds === undefined ? undefined : display.value.duration(row.boil_seconds),
          ];
    default:
      return [];
  }
}
</script>

<template>
  <ha-expansion-panel
    v-for="(stage, index) in state.journal"
    :key="stage.stage"
    :header="display.stage(stage.stage)"
    :secondary="
      stage.duration_seconds === null
        ? display.time(stage.entered_at)
        : display.duration(
            stage.stage === state.stage
              ? (elapsed ?? stage.duration_seconds)
              : stage.duration_seconds,
          )
    "
    :expanded="
      draft?.stage === stage.stage || (expanded[stage.stage] ?? stage.stage === state.stage)
    "
    :noCollapse.prop="draft?.stage === stage.stage"
    @expanded-changed="expanded[stage.stage] = $event.detail.expanded"
  >
    <ol class="timeline">
      <li v-if="index === 0" class="entry">
        <time :datetime="state.started_at">{{ display.time(state.started_at) }}</time>
        <span>{{ i18n.t("brew.fields.started_at") }}</span>
      </li>
      <li v-for="(row, position) in rows(stage)" :key="row.entry.id" class="entry">
        <div
          v-if="draft?.kind === 'edit' && draft.row.entry.id === row.entry.id && hass"
          :ref="setEditor"
        >
          <h4>{{ label(draft.row) }}</h4>
          <p v-if="facts(draft.row).some(Boolean)">
            {{ facts(draft.row).filter(Boolean).join(" · ") }}
          </p>
          <BreweryForm
            :definition="draft.row.form"
            :hass="hass"
            :show-datetime-time-zone="draft.zone"
            :i18n="i18n"
            :pending="pending || confirming"
            :confirm-disabled="!live || stale"
            :errors="errors"
            :confirm-label="i18n.t('brew.journal.actions.save_entry')"
            @confirm="save"
            @cancel="cancel"
            @change="
              (field) => {
                if (field === 'occurred_at') timeError = false;
              }
            "
          />
          <ha-button
            v-if="draft.row.can_delete"
            appearance="plain"
            :disabled="pending || confirming || !live || stale"
            @click="remove"
          >
            {{ i18n.t("brew.journal.actions.delete_entry") }}
          </ha-button>
        </div>
        <component
          :is="hass?.user?.is_admin ? 'button' : 'div'"
          v-else
          class="entry-content"
          :type="hass?.user?.is_admin ? 'button' : undefined"
          :disabled="hass?.user?.is_admin ? blocked || !live : undefined"
          @click="hass?.user?.is_admin && edit(stage, row, position)"
        >
          <time :datetime="row.entry.occurred_at">{{ display.time(row.entry.occurred_at) }}</time>
          <strong>{{ label(row) }}</strong>
          <span v-if="facts(row).some(Boolean)">{{ facts(row).filter(Boolean).join(" · ") }}</span>
          <span v-if="row.volume_at_20_c_l !== undefined">{{
            display.volumeAtReference(row.volume_at_20_c_l)
          }}</span>
          <span v-if="row.entry.text" class="note">{{ row.entry.text }}</span>
        </component>
      </li>
    </ol>

    <div
      v-if="draft && draft.stage === stage.stage && draft.kind !== 'edit' && hass"
      :ref="setEditor"
    >
      <h4>{{ i18n.t("brew.journal.actions.add_entry") }}</h4>
      <BreweryForm
        v-if="draft.kind === 'time'"
        :definition="draft.form"
        :hass="hass"
        :show-datetime-time-zone="draft.zone"
        :i18n="i18n"
        :pending="pending"
        :confirm-disabled="!live || stale"
        :errors="errors"
        :confirm-label="i18n.t('brew.journal.actions.choose_action')"
        @confirm="lookup"
        @cancel="cancel"
        @change="timeError = false"
      />
      <template v-else>
        <p><time :datetime="draft.occurredAt">{{ display.time(draft.occurredAt) }}</time></p>
        <template v-if="draft.kind === 'choose'">
          <p v-if="!draft.actions.length">{{ i18n.t("brew.journal.no_actions") }}</p>
          <ha-button
            v-for="action in draft.actions"
            :key="action.name"
            :disabled="!live || stale"
            @click="choose(action)"
          >
            {{ display.command(stage.stage, action.name) }}
          </ha-button>
          <ha-button appearance="plain" @click="cancel">{{
            i18n.t("ui.actions.cancel")
          }}</ha-button>
        </template>
        <template v-else>
          <h4>{{ display.command(stage.stage, draft.action.name) }}</h4>
          <BreweryForm
            :definition="draft.form"
            :hass="hass"
            :i18n="i18n"
            :pending="pending"
            :confirm-disabled="!live || stale"
            :confirm-label="i18n.t('brew.journal.actions.save_entry')"
            @confirm="save"
            @cancel="cancel"
          />
        </template>
      </template>
    </div>
    <ha-button
      v-else-if="hass?.user?.is_admin"
      appearance="plain"
      :disabled="blocked || !live"
      @click="startAdding(stage)"
    >
      {{ i18n.t("brew.journal.actions.add_entry") }}
    </ha-button>
    <ha-alert
      v-if="draft?.stage === stage.stage && (failure || stale)"
      alert-type="error"
      role="alert"
    >
      {{
        stale
          ? i18n.t("brew.messages.revision_conflict")
          : (failure?.message ?? i18n.t("ui.catalog.request_failed"))
      }}
    </ha-alert>
  </ha-expansion-panel>
</template>

<style scoped>
ha-expansion-panel {
  margin-block: 0.5rem;
}
.timeline {
  list-style: none;
  margin: 0;
  padding: 0;
}
.entry {
  min-width: 0;
  padding-block: 0.5rem;
  border-block-end: 1px solid var(--divider-color);
}
.entry-content {
  display: grid;
  width: 100%;
  gap: 0.25rem;
  overflow-wrap: anywhere;
}
button.entry-content {
  color: inherit;
  background: transparent;
  padding: 0.5rem;
  border: 0;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
button.entry-content:disabled {
  cursor: default;
}
.entry time {
  color: var(--secondary-text-color);
  font-size: 0.875em;
  display: block;
}
.note {
  white-space: pre-wrap;
}
h4 {
  margin: 0.5rem 0;
}
</style>
