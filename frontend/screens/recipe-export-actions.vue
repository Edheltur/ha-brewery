<script setup lang="ts">
import { useStore } from "@nanostores/vue";
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import type { RecipeCreation } from "../card-navigation";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { breweryWsError, callBreweryWS, wsErrorCode } from "../websocket/home-assistant";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  source: "recipe" | "batch";
  id: string;
  completed?: boolean;
  disabled?: boolean;
  creation?: RecipeCreation;
}>();
const emit = defineEmits<{ pending: [pending: boolean]; scaleOutdated: [error: unknown] }>();
const { hass, i18n } = useRecipeScreenUi();
const downloading = ref(false);
const editing = ref(false);
const attempts = props.creation ? useStore(props.creation.state) : undefined;
const attempt = computed(() => attempts?.value[props.id]);
const pending = computed(() => downloading.value || attempt.value?.phase === "pending");
defineExpose({ pending });
const formVisible = computed(() => editing.value || attempt.value?.phase === "failed");
const failure = shallowRef<CatalogFailure>();
const createFailure = shallowRef<CatalogFailure>();
let disposed = false;
onScopeDispose(() => (disposed = true));

const schema: FormDefinition["schema"] = [
  { name: "name", label_key: "ui.export.name", required: true, selector: { text: {} } },
];
const form = computed<FormDefinition>(() => {
  const data: FormValues = {};
  if (attempt.value?.phase === "failed") data.name = attempt.value.name;
  return { schema, data };
});

watch(
  () => attempt.value,
  async (current, _, onCleanup) => {
    createFailure.value = undefined;
    if (current?.phase !== "failed") return;
    let active = true;
    onCleanup(() => (active = false));
    const localized = await breweryWsError(hass.value, current.error);
    if (active) createFailure.value = localized;
  },
  { immediate: true },
);

async function download(isCurrent: () => boolean = () => true) {
  const client = hass.value;
  if (!client || props.disabled || pending.value) return;
  downloading.value = true;
  emit("pending", true);
  failure.value = undefined;
  try {
    const result = await (props.source === "recipe"
      ? callBreweryWS(client, { type: "brewery/recipes/export", recipe_id: props.id })
      : callBreweryWS(client, { type: "brewery/batches/export", batch_id: props.id }));
    if (disposed || !isCurrent()) return;
    const url = URL.createObjectURL(new Blob([result.document], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${result.name.replace(/[\\/:*?"<>|]/g, "_").trim() || "BeerJSON"}.json`;
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      // Android WebView reads the Blob asynchronously after the download callback.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  } catch (error) {
    if (disposed || !isCurrent()) return;
    if (wsErrorCode(error) === "recipe_scale_outdated") emit("scaleOutdated", error);
    else {
      const localized = await breweryWsError(client, error);
      if (!disposed && isCurrent()) failure.value = localized;
    }
  } finally {
    downloading.value = false;
    if (!disposed) emit("pending", false);
  }
}

function create(values: FormValues) {
  const client = hass.value;
  if (!props.completed || !client?.user?.is_admin || props.disabled || pending.value) return;
  if (typeof values.name === "string") void props.creation?.create(client, values.name);
}

function cancel() {
  editing.value = false;
  props.creation?.dismiss();
}
</script>

<template>
  <slot name="actions" :download="download">
    <div class="actions">
      <ha-button :disabled="disabled || pending" @click="download()">
        {{
          i18n.t(
            source === "recipe"
              ? "ui.export.recipe"
              : completed
                ? "ui.export.completed_batch"
                : "ui.export.batch_plan",
          )
        }}
      </ha-button>
      <ha-button
        v-if="creation && completed && hass?.user?.is_admin && !formVisible && !attempt"
        :disabled="disabled || pending"
        @click="editing = true"
      >
        {{ i18n.t("ui.export.create") }}
      </ha-button>
      <ha-button v-if="attempt?.phase === 'created'" @click="creation?.open()">
        {{ i18n.t("ui.export.open_recipe") }}
      </ha-button>
    </div>
  </slot>
  <BreweryForm
    v-if="
      formVisible &&
      completed &&
      hass?.user?.is_admin &&
      (!attempt || attempt.phase === 'failed' || attempt.phase === 'pending')
    "
    :definition="form"
    :hass="hass"
    :i18n="i18n"
    :pending="disabled || pending"
    :confirm-label="i18n.t('ui.export.create')"
    @confirm="create"
    @cancel="cancel"
  />
  <p v-if="attempt?.phase === 'pending' && !formVisible" role="status">
    {{ i18n.t("ui.states.loading") }}
  </p>
  <ha-alert
    v-if="attempt?.phase === 'uncertain' || createFailure || failure"
    alert-type="error"
    role="alert"
  >
    {{
      attempt?.phase === "uncertain"
        ? i18n.t("ui.export.create_uncertain")
        : (createFailure?.message ?? failure?.message ?? i18n.t("ui.catalog.request_failed"))
    }}
  </ha-alert>
</template>

<style scoped>
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-block: 12px;
}
</style>
