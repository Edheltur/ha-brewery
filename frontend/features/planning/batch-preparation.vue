<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { callBreweryWS, wsErrorCode } from "../../websocket/home-assistant";
import type { Commands } from "../../websocket/models.jsonschema";
import HaDestination from "../../shared/ha/ha-destination.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

type Plan = Commands["brewery/batches/get"]["result"];
type Suggestion = NonNullable<Plan["preparation_tasks"]>[number];
type Result = Commands["brewery/batches/send_preparation"]["result"];

const props = defineProps<{
  batchId: string;
  revision: number;
  recipeRevision: number;
  suggestions: Suggestion[];
  disabled: boolean;
}>();
const emit = defineEmits<{ sending: [boolean]; stale: [] }>();
const { hass, i18n, onlineContext } = useRecipeScreenUi();
function newRow(task: Suggestion) {
  return { task, selected: true, outcome: "" as "" | "added" | "failed" | "unconfirmed" };
}
const rows = ref(props.suggestions.map(newRow));
const sending = ref(false);
function sameTask(a: Suggestion, b: Suggestion) {
  return (
    a.kind === b.kind &&
    a.recipe_name === b.recipe_name &&
    a.due_date === b.due_date &&
    a.water_l === b.water_l
  );
}
const stale = ref(false);
function markUnconfirmed(row: (typeof rows.value)[number]) {
  row.outcome = "unconfirmed";
  row.selected = false;
}
let inFlight: typeof rows.value | undefined;
const entityId = ref<string>();
watch(
  [() => props.batchId, () => hass.value?.user?.id],
  () => {
    inFlight = undefined;
    entityId.value = undefined;
    rows.value = props.suggestions.map(newRow);
    stale.value = false;
  },
  { flush: "sync" },
);
watch(
  () => props.suggestions,
  (suggestions) => {
    const next = suggestions.map(
      (task) =>
        rows.value.find((row) => sameTask(row.task, task)) ??
        inFlight?.find((row) => sameTask(row.task, task)) ??
        newRow(task),
    );
    if (next.length !== rows.value.length || next.some((row, i) => row !== rows.value[i])) {
      rows.value = next;
      stale.value = false;
    }
  },
  { flush: "sync" },
);
const exactList = computed(() => {
  const id = entityId.value;
  const state = id && hass.value?.states?.[id];
  return state && state.state !== "unavailable"
    ? `/todo?${new URLSearchParams({ entity_id: id })}`
    : undefined;
});
defineExpose({
  clearStale() {
    stale.value = false;
  },
});
const newSelection = computed(() => rows.value.filter((row) => row.selected && !row.outcome));
const retrySelection = computed(() =>
  rows.value.filter((row) => row.selected && row.outcome === "failed"),
);
const added = computed(() => rows.value.filter(({ outcome }) => outcome === "added").length);
const failed = computed(() => rows.value.some(({ outcome }) => outcome === "failed"));
const unconfirmed = computed(() => rows.value.some(({ outcome }) => outcome === "unconfirmed"));
const hasNew = computed(() => rows.value.some(({ outcome }) => outcome === ""));
const blocked = computed(
  () =>
    !onlineContext.value ||
    hass.value?.connection?.connected === false ||
    !hass.value?.user ||
    props.disabled ||
    stale.value ||
    sending.value,
);
const quantity = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);

function dueDate(date: string) {
  return new Intl.DateTimeFormat(hass.value?.language, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(date + "T00:00:00Z"));
}

function applyResult(result: Result, submitted: typeof rows.value) {
  entityId.value = result.entity_id;
  for (const row of submitted) {
    if (result.added.includes(row.task.kind)) {
      row.outcome = "added";
      row.selected = false;
    } else if (result.failed.includes(row.task.kind)) {
      row.outcome = "failed";
    } else {
      markUnconfirmed(row);
    }
  }
}

async function send(submitted: typeof rows.value) {
  const client = hass.value;
  if (!client || blocked.value || !submitted.length) return;

  const { revision, recipeRevision } = props;
  const plan = rows.value;
  inFlight = submitted;
  sending.value = true;
  emit("sending", true);
  try {
    const result = await callBreweryWS(client, {
      type: "brewery/batches/send_preparation",
      batch_id: props.batchId,
      expected_revision: revision,
      expected_recipe_revision: recipeRevision,
      selected: submitted.map(({ task }) => task.kind),
    });
    if (inFlight !== submitted) return;
    const matched = submitted.filter((row) => rows.value.includes(row));
    if (matched.length) applyResult(result, matched);
  } catch (error) {
    if (inFlight !== submitted) return;
    const code = wsErrorCode(error);
    const rejected =
      code === "planning_conflict" ||
      code === "batch_not_found" ||
      code === "recipe_not_found" ||
      code === "batch_started";
    if (rejected) {
      if (rows.value === plan) stale.value = true;
    } else {
      submitted.filter((row) => rows.value.includes(row)).forEach(markUnconfirmed);
    }
  } finally {
    inFlight = undefined;
    sending.value = false;
    emit("sending", false);
  }
}
</script>

<template>
  <ha-expansion-panel :header="i18n.t('tasks.title') ?? ''">
    <ul class="tasks">
      <li v-for="row in rows" :key="row.task.kind">
        <ha-checkbox
          v-if="row.outcome !== 'added' && row.outcome !== 'unconfirmed'"
          :checked.prop="row.selected"
          :disabled.prop="blocked"
          @change="row.selected = ($event.currentTarget as HTMLInputElement).checked"
        >
          {{ i18n.t(`tasks.preparation_labels.${row.task.kind}`) }}
        </ha-checkbox>
        <div v-else class="confirmed-row">
          <ha-icon
            v-if="row.outcome === 'added'"
            class="success"
            icon="mdi:check"
            aria-hidden="true"
          />
          <span>{{ i18n.t(`tasks.preparation_labels.${row.task.kind}`) }}</span>
        </div>
        <div class="task-details">
          <span v-if="row.task.due_date">
            {{ i18n.t("tasks.fields.due_date") }}
            <time :datetime="row.task.due_date">{{ dueDate(row.task.due_date) }}</time>
          </span>
          <span v-if="row.task.water_l !== undefined">
            {{ quantity.quantity({ value: row.task.water_l, unit: "l" }, "waterPlan") }}
          </span>
          <span v-if="row.outcome" :class="{ success: row.outcome === 'added' }">
            {{ i18n.t(`tasks.results.${row.outcome}`) }}
          </span>
        </div>
      </li>
    </ul>
    <div class="actions">
      <ha-button
        class="brewery-button-wrap"
        v-if="hasNew"
        type="button"
        appearance="plain"
        :disabled.prop="blocked || !newSelection.length"
        @click="send(newSelection)"
      >
        <ha-icon slot="start" icon="mdi:plus" aria-hidden="true" />
        {{ i18n.t("tasks.actions.add_preparation", { count: newSelection.length }) }}
      </ha-button>
      <ha-button
        class="brewery-button-wrap"
        v-if="failed"
        type="button"
        appearance="plain"
        :disabled.prop="blocked || !retrySelection.length"
        @click="send(retrySelection)"
      >
        <ha-icon slot="start" icon="mdi:refresh" aria-hidden="true" />
        {{ i18n.t("tasks.actions.retry_failed", { count: retrySelection.length }) }}
      </ha-button>
      <ha-button
        class="brewery-button-wrap"
        v-if="stale"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="emit('stale')"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
      <HaDestination v-if="exactList" :path="exactList" icon="mdi:format-list-checks">
        {{ i18n.t("tasks.actions.open_preparation_list") }}
      </HaDestination>
      <HaDestination v-else-if="unconfirmed" path="/todo" icon="mdi:format-list-checks">
        {{ i18n.t("tasks.actions.check_todo") }}
      </HaDestination>
    </div>
    <p v-if="sending" role="status">{{ i18n.t("tasks.results.sending") }}</p>
    <p role="status" :class="{ 'visually-hidden': !failed && !unconfirmed }">
      {{ added ? i18n.t("tasks.results.added_count", { count: added }) : "" }}
    </p>
    <p v-if="failed" role="alert">
      {{ i18n.t(entityId ? "tasks.results.partial_failure" : "tasks.results.list_unavailable") }}
    </p>
    <p v-if="unconfirmed" role="alert">{{ i18n.t("tasks.results.check_unconfirmed") }}</p>
    <p v-if="stale" role="alert">{{ i18n.t("tasks.results.stale") }}</p>
  </ha-expansion-panel>
</template>

<style scoped>
.tasks {
  list-style: none;
  padding-inline-start: 0;
}
.tasks li + li {
  margin-block-start: var(--ha-space-3, 12px);
}
.tasks ha-checkbox {
  display: block;
}
.tasks ha-checkbox::part(base) {
  min-height: 44px;
}
.tasks ha-checkbox::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.confirmed-row,
.task-details {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.task-details {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
.task-details:empty {
  display: none;
}
.success {
  color: var(--success-color);
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  clip-path: inset(50%);
  overflow: hidden;
  white-space: nowrap;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.actions > ha-button {
  max-inline-size: 100%;
}
</style>
