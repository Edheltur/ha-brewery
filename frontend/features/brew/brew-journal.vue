<script setup lang="ts">
import {
  computed,
  nextTick,
  onScopeDispose,
  ref,
  shallowRef,
  watch,
  type ObjectDirective,
  type WatchStopHandle,
} from "vue";
import BreweryForm from "../../shared/forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../../shared/forms/models.jsonschema";
import { confirmDeletion, restoreDeletionFocus } from "../../shared/ha/ha-confirm-deletion";
import { breweryWsError } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import { journalDisplay, type JournalEntry, type JournalStage } from "./brew-display";
import { useBrewClock } from "./brew-clock";
import BrewMeasurementDetail from "./brew-measurement-detail.vue";
import BrewFormContext from "./brew-form-context.vue";
import { stageAppearance } from "./brew-stage-appearance";
import { planningTimestamp } from "../planning/planning-date";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

const props = defineProps<{
  state: BrewState;
  live?: boolean;
  mutate?: (request: BrewRequest) => Promise<BrewMutation>;
  readOnly?: boolean;
  readSnapshot?: () => Promise<BrewState>;
}>();
const { hass, i18n, formatting, dark, canBrew } = useRecipeScreenUi();
const display = computed(() =>
  journalDisplay(
    i18n.value,
    formatting.value,
    props.state.time_zone,
    props.state.journal.some((row) => row.stage === "water_preparation"),
  ),
);
const elapsed = useBrewClock();
const currentDuration = computed(() => {
  const seconds = elapsed?.value;
  return seconds === undefined ? undefined : display.value.duration(seconds);
});

// The directive owns the HA property for both live and recorded durations.
type StagePanel = HTMLElementTagNameMap["ha-expansion-panel"];
const subtitleEffects = new WeakMap<StagePanel, WatchStopHandle>();
function setSecondary(panel: StagePanel, recorded: string | undefined) {
  subtitleEffects.get(panel)?.();
  subtitleEffects.delete(panel);
  if (recorded !== undefined) {
    panel.secondary = recorded;
    return;
  }
  subtitleEffects.set(
    panel,
    watch(
      currentDuration,
      (duration) => {
        if (duration !== undefined) panel.secondary = duration;
      },
      { immediate: true, flush: "post" },
    ),
  );
}
const vStageSecondary: ObjectDirective<StagePanel, string | undefined> = {
  mounted(panel, { value }) {
    setSecondary(panel, value);
  },
  updated(panel, { value, oldValue }) {
    if (value !== oldValue) setSecondary(panel, value);
  },
  beforeUnmount(panel) {
    subtitleEffects.get(panel)?.();
  },
};
function stageSecondary(stage: JournalStage) {
  if (stage.duration_seconds === null) return display.value.eventTime(stage.entered_at);
  if (elapsed && !props.readOnly && stage.stage === props.state.stage) return undefined;
  return display.value.duration(stage.duration_seconds);
}
const canEdit = computed(() => !props.readOnly && Boolean(canBrew.value && props.mutate));
const pencilPath =
  "M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25M20.71 7.04a1 1 0 0 0 0-1.42l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z";
type Anchor = { stage: string; revision: number; zone: string };
type Draft = Anchor &
  (
    | { kind: "edit"; row: JournalEntry; index: number }
    | { kind: "note"; occurredAt: string; form: FormDefinition }
  );
const draft = shallowRef<Draft>();
const pending = ref(false);
const noteStage = ref<string>();
let opener: HTMLElement | undefined;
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
  const form = current?.kind === "edit" ? current.row.form : current?.form;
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

function show(next: Draft, trigger: EventTarget | null) {
  opener = trigger instanceof HTMLElement ? trigger : undefined;
  noteStage.value = undefined;
  failure.value = undefined;
  timeError.value = undefined;
  expanded.value[next.stage] = true;
  draft.value = next;
  void nextTick(() => {
    editor.value?.focus({ preventScroll: true });
    editor.value?.scrollIntoView?.({ block: "nearest" });
  });
}
const editor = ref<HTMLElement>();
function setEditor(element: unknown) {
  if (element instanceof HTMLElement) editor.value = element;
}

function edit(stage: JournalStage, row: JournalEntry, index: number, event: MouseEvent) {
  if (blocked.value || !props.live || !canEdit.value) return;
  show({ ...opening(stage), kind: "edit", row, index }, event.currentTarget);
}

function startNote(stage: JournalStage, event: MouseEvent) {
  const readSnapshot = props.readSnapshot;
  if (
    !readSnapshot ||
    blocked.value ||
    !props.live ||
    !canEdit.value ||
    stage.duration_seconds !== null
  )
    return;
  const anchor = opening(stage);
  const trigger = event.currentTarget;
  noteStage.value = anchor.stage;
  void run(async () => {
    const snapshot = await readSnapshot();
    if (dialog.signal.aborted || !props.live || !canEdit.value) return;
    if (
      snapshot.batch_id !== props.state.batch_id ||
      snapshot.stage !== anchor.stage ||
      snapshot.revision !== anchor.revision ||
      props.state.revision !== anchor.revision
    ) {
      failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
      return;
    }
    show(
      {
        ...anchor,
        kind: "note",
        occurredAt: snapshot.observed_at,
        form: {
          schema: [
            {
              name: "text",
              label_key: "brew.journal.fields.text",
              required: true,
              selector: { text: { multiline: true } },
            },
          ],
          data: {},
        },
      },
      trigger,
    );
  });
}

function toggle(stage: string, value: boolean) {
  if (draft.value?.stage !== stage) expanded.value[stage] = value;
}

function color(stage: string) {
  const appearance = stageAppearance(stage);
  return dark.value ? appearance?.dark : appearance?.light;
}

function cancel() {
  draft.value = undefined;
  timeError.value = undefined;
  failure.value = undefined;
  const trigger = opener;
  opener = undefined;
  if (trigger) void nextTick(() => restoreDeletionFocus(trigger, () => !blocked.value));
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

async function commit(request: BrewRequest) {
  const mutate = props.mutate;
  if (!mutate) return;
  let applied = false;
  await run(async () => {
    const result = await mutate(request);
    applied = result.outcome === "applied";
    if (!applied) failure.value = { message: i18n.value.t("brew.messages.revision_conflict") };
  });
  if (applied) cancel();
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
  if (!current || pending.value || confirming.value || !props.live || !canEdit.value || stale.value)
    return;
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
  } else {
    void commit({
      type: "brewery/brews/add_historical",
      ...base(current),
      stage: current.stage,
      action: "add_note",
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
    current.row.entry.type === "transition" ||
    stale.value ||
    !props.live ||
    !canEdit.value ||
    pending.value ||
    confirming.value ||
    !(event.currentTarget instanceof HTMLElement)
  )
    return;
  const trigger = event.currentTarget;
  const focusTrigger = () =>
    nextTick(() => restoreDeletionFocus(trigger, () => draft.value === current));
  confirming.value = true;
  confirmDeletion(trigger, {
    title: i18n.value.t("brew.journal.actions.delete_entry") ?? "",
    text: i18n.value.t("brew.journal.delete_question") ?? "",
    items: display.value ? [display.value.description(current.row)] : undefined,
    cancel: i18n.value.t("ui.actions.cancel") ?? "",
    confirm: i18n.value.t("brew.journal.actions.delete_entry") ?? "",
    signal: dialog.signal,
    accept: () => {
      if (!props.live || !canEdit.value || stale.value) return;
      void commit({
        type: "brewery/brews/delete_entry",
        ...base(current),
        entry_id: current.row.entry.id,
      }).then(focusTrigger);
    },
    closed: (accepted) => {
      confirming.value = false;
      if (!accepted) void focusTrigger();
    },
  });
}

function isInstrumentMeasurement(entry: JournalEntry["entry"]) {
  return entry.type === "measurement" && (entry.metric === "density" || entry.metric === "ph");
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
  <template v-if="display">
    <ha-expansion-panel
      v-for="(stage, index) in state.journal"
      :key="stage.stage"
      :header="display.stage(stage.stage)"
      v-stage-secondary="stageSecondary(stage)"
      :expanded="
        draft?.stage === stage.stage ||
        (expanded[stage.stage] ?? (!readOnly && stage.stage === state.stage))
      "
      :noCollapse.prop="draft?.stage === stage.stage"
      :style="{ '--journal-stage-color': color(stage.stage) }"
      @expanded-changed="toggle(stage.stage, $event.detail.expanded)"
    >
      <ol class="timeline">
        <li v-if="index === 0" class="entry entry-content">
          <time :datetime="state.started_at">{{ display.eventTime(state.started_at) }}</time>
          <ha-icon :icon="stageAppearance(stage.stage)?.icon ?? 'mdi:play'" aria-hidden="true" />
          <strong>{{ i18n.t("brew.fields.started_at") }}</strong>
        </li>
        <li v-for="(row, position) in rows(stage)" :key="row.entry.id" class="entry">
          <div class="entry-content">
            <time :datetime="row.entry.occurred_at">{{
              display.eventTime(row.entry.occurred_at)
            }}</time>
            <ha-icon :icon="display.icon(row) ?? 'mdi:circle-small'" aria-hidden="true" />
            <div class="facts">
              <strong>{{ display.label(row) }}</strong>
              <BrewMeasurementDetail
                v-if="row.entry.type === 'measurement' && !isInstrumentMeasurement(row.entry)"
                :row="row"
                :display="display"
              />
              <span
                v-else-if="
                  row.entry.type !== 'sample' &&
                  row.entry.type !== 'measurement' &&
                  row.entry.type !== 'note' &&
                  display.summary(row)
                "
              >
                {{ display.summary(row) }}
              </span>
              <span v-if="row.entry.text" class="note">{{ row.entry.text }}</span>
            </div>
            <ha-icon-button
              v-if="canEdit && row.form.schema.length"
              :path="pencilPath"
              :label="`${i18n.t('brew.journal.actions.edit_entry')} · ${display.eventTime(row.entry.occurred_at)} · ${display.label(row)}`"
              :disabled="blocked || !live"
              @click="edit(stage, row, position, $event)"
            />
          </div>
          <BrewMeasurementDetail
            v-if="row.entry.type === 'sample'"
            class="sample-detail"
            :row="row"
            :display="display"
          />
          <BrewMeasurementDetail
            v-else-if="isInstrumentMeasurement(row.entry)"
            class="instrument-detail"
            :row="row"
            :display="display"
          />
          <div
            v-if="draft?.kind === 'edit' && draft.row.entry.id === row.entry.id"
            :ref="setEditor"
            class="editor"
            tabindex="-1"
          >
            <BrewFormContext retain-on-disconnect v-slot="{ hass: editorHass }">
              <BreweryForm
                :definition="draft.row.form"
                :format-number="display.plannedDoseFormatter(draft.row)"
                :hass="editorHass"
                visually-hidden-date-label="occurred_at"
                :i18n="i18n"
                :pending="pending || confirming"
                :confirm-disabled="!canEdit || !live || stale"
                :errors="errors"
                :confirm-label="i18n.t('brew.journal.actions.save_entry')"
                @confirm="save"
                @cancel="cancel"
                @change="change"
                @number-text-change="change"
              />
            </BrewFormContext>
            <ha-button
              v-if="draft.row.can_delete && draft.row.entry.type !== 'transition'"
              appearance="plain"
              variant="danger"
              :disabled="pending || confirming || !canEdit || !live || stale"
              @click="remove"
            >
              {{ i18n.t("brew.journal.actions.delete_entry") }}
            </ha-button>
          </div>
        </li>
      </ol>
      <div
        v-if="draft?.kind === 'note' && draft.stage === stage.stage"
        :ref="setEditor"
        class="editor"
        tabindex="-1"
      >
        <BrewFormContext retain-on-disconnect v-slot="{ hass: editorHass }">
          <BreweryForm
            :definition="draft.form"
            :hass="editorHass"
            :i18n="i18n"
            :pending="pending"
            :confirm-disabled="!canEdit || !live || stale"
            :errors="errors"
            :confirm-label="i18n.t('brew.journal.actions.save_entry')"
            @confirm="save"
            @cancel="cancel"
            @change="change"
          />
        </BrewFormContext>
      </div>
      <ha-button
        v-if="canEdit && readSnapshot && stage.duration_seconds === null"
        v-show="draft?.kind !== 'note' || draft.stage !== stage.stage"
        appearance="plain"
        :disabled="blocked || !live"
        @click="startNote(stage, $event)"
      >
        <ha-icon slot="start" icon="mdi:note-text" aria-hidden="true" />
        {{ display.command(stage.stage, "add_note") }}
      </ha-button>
      <ha-alert
        v-if="(draft?.stage ?? noteStage) === stage.stage && ((failure && !fieldFailure) || stale)"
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
</template>

<style scoped>
ha-expansion-panel {
  margin-block: var(--ha-space-2, 8px);
}
.timeline {
  list-style: none;
  margin: 0;
  padding: 0;
}
.entry {
  min-width: 0;
  border-block-end: 1px solid var(--divider-color);
}
.entry-content {
  display: grid;
  grid-template-columns: 5ch 24px minmax(0, 1fr) auto;
  align-items: start;
  line-height: max(24px, 1.5em);
  gap: var(--ha-space-2, 8px);
  padding-block: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
time {
  color: var(--secondary-text-color);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.sample-detail,
.instrument-detail {
  margin-block-end: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.sample-detail {
  padding: var(--ha-space-2, 8px);
  border-radius: var(--ha-border-radius-sm, 4px);
  background: var(--secondary-background-color);
}
.entry-content > ha-icon {
  /* ha-lint-disable-next-line ha-colors -- Journal heading matches the stage series in the report. */
  color: var(--journal-stage-color, var(--secondary-text-color));
}
.entry-content ha-icon-button {
  --ha-icon-button-size: 44px;
  margin-block: calc(-1 * var(--ha-space-2, 8px));
}
.facts {
  min-width: 0;
  display: grid;
  gap: var(--ha-space-1, 4px);
}
.note {
  white-space: pre-wrap;
}
.editor {
  min-width: 0;
  overflow-wrap: anywhere;
  padding-block: var(--ha-space-2, 8px);
}
</style>
