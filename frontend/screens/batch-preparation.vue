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
watch([() => props.suggestions, sending], ([suggestions, pending]) => {
  if (pending) return;
  rows.value = suggestions.map((task) => {
    const row = rows.value.find((row) => row.task.kind === task.kind);
    return row ? { ...row, task } : newRow(task);
  });
});
const sent = ref(false);
const issue = ref<"stale" | "uncertain">();
const entityId = ref<string>();
defineExpose({
  clearStale() {
    if (issue.value === "stale") issue.value = undefined;
  },
});
const selected = computed(() =>
  rows.value.filter(({ selected, outcome }) => selected && (!sent.value || outcome === "failed")),
);
const added = computed(() => rows.value.filter(({ outcome }) => outcome === "added").length);
const failed = computed(() => rows.value.some(({ outcome }) => outcome === "failed"));
const unconfirmed = computed(() => rows.value.some(({ outcome }) => outcome === "unconfirmed"));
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

function applyResult(result: Result) {
  sent.value = true;
  entityId.value = result.entity_id ?? entityId.value;
  for (const row of rows.value) {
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

  sending.value = true;
  emit("sending", true);
  try {
    applyResult(
      await callBreweryWS(client, {
        type: "brewery/batches/send_preparation",
        batch_id: props.batchId,
        expected_revision: props.revision,
        expected_recipe_revision: props.recipeRevision,
        selected: selected.value.map(({ task }) => task.kind),
      }),
    );
  } catch (error) {
    const code = wsErrorCode(error);
    issue.value =
      code === "planning_conflict" ||
      code === "batch_not_found" ||
      code === "recipe_not_found" ||
      code === "batch_started"
        ? "stale"
        : "uncertain";
  } finally {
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
            :disabled="disabled || sending || !!issue || (sent && row.outcome !== 'failed')"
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
        v-if="!sent || failed"
        type="button"
        appearance="plain"
        :disabled.prop="disabled || sending || !!issue || !selected.length"
        @click="send"
      >
        {{ i18n.t(sent ? "tasks.actions.retry_failed" : "tasks.actions.add_preparation") }}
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
    <p v-if="sent" role="status">{{ i18n.t("tasks.results.added_count", { count: added }) }}</p>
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
