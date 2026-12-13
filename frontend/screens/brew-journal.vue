<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef } from "vue";
import BrewJournalFact from "./brew-journal-fact.vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { confirmDeletion, restoreDeletionFocus } from "../ha-confirm-deletion";
import { breweryWsError, callBreweryWS } from "../websocket/home-assistant";
import type { BrewState, Commands } from "../websocket/models.jsonschema";
import { journalDisplay, type JournalEntry, type JournalStage } from "./brew-display";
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
const display = computed(() => journalDisplay(i18n.value, hass.value!, props.state.time_zone));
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
const failure = shallowRef<{ message?: string; path?: string; fieldMessageKey?: string }>();
const timeError = ref<"occurred_at" | "yeast_occurred_at">();
const expanded = ref<Record<string, boolean>>({});
const dialog = new AbortController();
onScopeDispose(() => dialog.abort());
defineExpose({ blocked });

const fieldFailure = computed(() => {
  const current = draft.value;
  const error = failure.value;
  const form =
    current?.kind === "edit"
      ? current.row.form
      : current?.kind === "add"
        ? current.form
        : undefined;
  return error?.path &&
    error.fieldMessageKey &&
    form?.schema.some(({ name }) => name === error.path)
    ? { [error.path]: error.fieldMessageKey }
    : undefined;
});

function change(field: string) {
  if (field === timeError.value) timeError.value = undefined;
  if (field === failure.value?.path) failure.value = undefined;
}

const errors = computed(() =>
  timeError.value
    ? { [timeError.value]: i18n.value.t("brew.messages.invalid_local_time") ?? "" }
    : fieldFailure.value,
);

function opening(stage: JournalStage) {
  return { stage: stage.stage, revision: props.state.revision, zone: props.state.time_zone };
}

function show(next: Draft, scroll = true) {
  failure.value = undefined;
  timeError.value = undefined;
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
  timeError.value = undefined;
  failure.value = undefined;
}

function localTime(
  value: FormValues[string] | undefined,
  zone: string,
  field: NonNullable<typeof timeError.value> = "occurred_at",
) {
  const resolved = typeof value === "string" ? planningTimestamp(value, zone) : undefined;
  timeError.value = resolved === undefined ? field : undefined;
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
  if (
    current?.kind !== "choose" ||
    !props.live ||
    stale.value ||
    action.parameters.unavailable_reason
  )
    return;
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
  const { occurred_at, yeast_occurred_at, ...values } = input;
  if (current.kind === "edit") {
    const original = current.row.form.data.occurred_at;
    const changed = !sameWallTime(occurred_at, original);
    const instant = changed ? localTime(occurred_at, current.zone) : undefined;
    if (changed && !instant) return;
    if (
      values.yeast_index !== "none" &&
      !sameWallTime(yeast_occurred_at, current.row.form.data.yeast_occurred_at)
    ) {
      const pitchedAt = localTime(yeast_occurred_at, current.zone, "yeast_occurred_at");
      if (!pitchedAt) return;
      values.yeast_occurred_at = pitchedAt;
    }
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
          <h4>{{ display.label(draft.row) }}</h4>
          <p v-if="display.facts(draft.row).some(Boolean)">
            {{ display.facts(draft.row).filter(Boolean).join(" · ") }}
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
            @change="change"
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
          <BrewJournalFact :row="row" :display="display" />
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
        @change="timeError = undefined"
      />
      <template v-else>
        <p><time :datetime="draft.occurredAt">{{ display.time(draft.occurredAt) }}</time></p>
        <template v-if="draft.kind === 'choose'">
          <p v-if="!draft.actions.length">{{ i18n.t("brew.journal.no_actions") }}</p>
          <div v-for="action in draft.actions" :key="action.name">
            <ha-button
              :disabled="!live || stale || Boolean(action.parameters.unavailable_reason)"
              @click="choose(action)"
            >
              {{ display.command(stage.stage, action.name) }}
            </ha-button>
            <p v-if="action.parameters.unavailable_reason === 'no_density_instruments'">
              {{ i18n.t("ui.density.no_density_instruments") }}
            </p>
            <p v-else-if="action.parameters.unavailable_reason === 'no_sample_instruments'">
              {{ i18n.t("brew.sample.no_instruments") }}
            </p>
          </div>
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
            :errors="errors"
            :confirm-label="i18n.t('brew.journal.actions.save_entry')"
            @confirm="save"
            @cancel="cancel"
            @change="change"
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
      v-if="draft?.stage === stage.stage && ((failure && !fieldFailure) || stale)"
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
h4 {
  margin: 0.5rem 0;
}
</style>
