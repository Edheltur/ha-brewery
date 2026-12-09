<script setup lang="ts">
import { onScopeDispose, ref, shallowRef } from "vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../websocket/home-assistant";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  source: "recipe" | "batch";
  id: string;
  completed?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ pending: [pending: boolean]; created: [id: string] }>();
const { hass, i18n } = useRecipeScreenUi();
const pending = ref(false);
const editing = ref(false);
const uncertain = ref(false);
const failure = shallowRef<CatalogFailure>();
let disposed = false;
onScopeDispose(() => (disposed = true));

const form: FormDefinition = {
  schema: [{ name: "name", label_key: "ui.export.name", required: true, selector: { text: {} } }],
  data: {},
};

async function run<T>(
  command: (client: HomeAssistant) => Promise<T>,
  creating = false,
): Promise<T | undefined> {
  const client = hass.value;
  if (!client || props.disabled || pending.value) return;
  pending.value = true;
  emit("pending", true);
  failure.value = undefined;
  try {
    const result = await command(client);
    return disposed ? undefined : result;
  } catch (error) {
    if (!disposed) {
      if (creating && typeof wsErrorCode(error) !== "string") uncertain.value = true;
      else failure.value = await breweryWsError(client, error);
    }
  } finally {
    pending.value = false;
    if (!disposed) emit("pending", false);
  }
}

async function download() {
  await run(async (client) => {
    const result = await (props.source === "recipe"
      ? callBreweryWS(client, { type: "brewery/recipes/export", recipe_id: props.id })
      : callBreweryWS(client, { type: "brewery/batches/export", batch_id: props.id }));
    if (disposed) return;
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
  });
}

async function create(values: FormValues) {
  const name = typeof values.name === "string" ? values.name.trim() : "";
  if (!props.completed || !hass.value?.user?.is_admin || uncertain.value) return;
  const result = await run(
    (client) =>
      callBreweryWS(client, { type: "brewery/batches/create_recipe", batch_id: props.id, name }),
    true,
  );
  if (result && !disposed) emit("created", result.recipe.id);
}
</script>

<template>
  <div class="actions">
    <ha-button :disabled="disabled || pending" @click="download">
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
      v-if="completed && hass?.user?.is_admin && !editing && !uncertain"
      :disabled="disabled || pending"
      @click="editing = true"
    >
      {{ i18n.t("ui.export.create") }}
    </ha-button>
  </div>
  <BreweryForm
    v-if="editing && completed && hass?.user?.is_admin && !uncertain"
    :definition="form"
    :hass="hass"
    :i18n="i18n"
    :pending="disabled || pending"
    :confirm-label="i18n.t('ui.export.create')"
    @confirm="create"
    @cancel="editing = false"
  />
  <ha-alert v-if="uncertain || failure" alert-type="error" role="alert">
    {{
      uncertain
        ? i18n.t("ui.export.create_uncertain")
        : (failure?.message ?? i18n.t("ui.catalog.request_failed"))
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
