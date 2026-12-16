<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { createQuantityFormatter } from "../quantity-format";
import { callBreweryWS, wsErrorCode } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";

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
const { hass, i18n } = useRecipeScreenUi();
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
const issue = ref<"stale" | "uncertain">();
let inFlight: typeof rows.value | undefined;
watch(
  () => props.suggestions,
  (suggestions) => {
    const next = suggestions.map(
      (task) => rows.value.find((row) => sameTask(row.task, task)) ?? newRow(task),
    );
    if (next.length !== rows.value.length || next.some((row, i) => row !== rows.value[i])) {
      for (const row of inFlight ?? []) {
        if (!next.includes(row)) continue;
        row.outcome = "unconfirmed";
        row.selected = false;
      }
      rows.value = next;
      issue.value = undefined;
    }
  },
  { flush: "sync" },
);
const entityId = ref<string>();
defineExpose({
  clearStale() {
    if (issue.value === "stale") issue.value = undefined;
  },
});
const selected = computed(() =>
  rows.value.filter(
    ({ selected, outcome }) => selected && (outcome === "" || outcome === "failed"),
  ),
);
const added = computed(() => rows.value.filter(({ outcome }) => outcome === "added").length);
const failed = computed(() => rows.value.some(({ outcome }) => outcome === "failed"));
const unconfirmed = computed(() => rows.value.some(({ outcome }) => outcome === "unconfirmed"));
const hasNew = computed(() => rows.value.some(({ outcome }) => outcome === ""));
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
  entityId.value = result.entity_id ?? entityId.value;
  for (const row of submitted) {
    if (result.added.includes(row.task.kind)) {
      row.outcome = "added";
      row.selected = false;
    } else if (result.uncertain.includes(row.task.kind)) {
      row.outcome = "unconfirmed";
      row.selected = false;
    } else if (result.failed.includes(row.task.kind)) {
      row.outcome = "failed";
    }
  }
}

async function send() {
  const client = hass.value;
  if (
    !client?.user?.is_admin ||
    sending.value ||
    props.disabled ||
    issue.value ||
    !selected.value.length
  )
    return;

  const submitted = selected.value;
  const plan = rows.value;
  inFlight = submitted;
  sending.value = true;
  emit("sending", true);
  try {
    const result = await callBreweryWS(client, {
      type: "brewery/batches/send_preparation",
      batch_id: props.batchId,
      expected_revision: props.revision,
      expected_recipe_revision: props.recipeRevision,
      selected: submitted.map(({ task }) => task.kind),
    });
    if (rows.value === plan) applyResult(result, submitted);
  } catch (error) {
    if (rows.value !== plan) return;
    const code = wsErrorCode(error);
    issue.value =
      code === "planning_conflict" ||
      code === "batch_not_found" ||
      code === "recipe_not_found" ||
      code === "batch_started"
        ? "stale"
        : "uncertain";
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
        <label>
          <input
            v-model="row.selected"
            type="checkbox"
            :disabled="
              disabled ||
              sending ||
              !!issue ||
              row.outcome === 'added' ||
              row.outcome === 'unconfirmed'
            "
          />
          {{ i18n.t(`tasks.preparation.${row.task.kind}`, { recipe_name: row.task.recipe_name }) }}
        </label>
        <div v-if="row.task.due_date">
          {{ i18n.t("tasks.fields.due_date") }} ·
          <time :datetime="row.task.due_date">{{ dueDate(row.task.due_date) }}</time>
        </div>
        <div v-if="row.task.water_l !== undefined">
          {{ quantity.quantity({ value: row.task.water_l, unit: "l" }, "waterPlan") }}
        </div>
        <div v-if="row.outcome">
          {{ i18n.t(`tasks.results.${row.outcome}`) }}
        </div>
      </li>
    </ul>
    <div class="actions">
      <ha-button
        v-if="hasNew || failed"
        type="button"
        appearance="plain"
        :disabled.prop="disabled || sending || !!issue || !selected.length"
        @click="send"
      >
        {{
          i18n.t(
            selected.some(({ outcome }) => !outcome) || !failed
              ? "tasks.actions.add_preparation"
              : "tasks.actions.retry_failed",
          )
        }}
      </ha-button>
      <ha-button
        v-if="issue === 'stale'"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="emit('stale')"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
      <a
        v-if="entityId || unconfirmed || issue === 'uncertain'"
        :href="entityId ? `/todo?entity_id=${entityId}` : '/todo'"
      >
        {{ i18n.t("tasks.actions.open_preparation_list") }}
      </a>
    </div>
    <p v-if="sending" role="status">{{ i18n.t("tasks.results.sending") }}</p>
    <p v-if="added || failed || unconfirmed" role="status">
      {{ i18n.t("tasks.results.added_count", { count: added }) }}
    </p>
    <p v-if="failed" role="alert">{{ i18n.t("tasks.results.partial_failure") }}</p>
    <p v-if="unconfirmed" role="alert">{{ i18n.t("tasks.results.check_unconfirmed") }}</p>
    <p v-if="issue" role="alert">{{ i18n.t(`tasks.results.${issue}`) }}</p>
  </ha-expansion-panel>
</template>

<style scoped>
.tasks {
  list-style: none;
  padding-inline-start: 0;
}
.tasks li + li {
  margin-block-start: 0.75rem;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
}
</style>
