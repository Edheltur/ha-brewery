<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { callBreweryWS } from "../websocket/home-assistant";
import {
  hasFermentation,
  resolveFermentation,
  type FermentationData,
  type TransferLink,
} from "./fermentation-data";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ batchId: string; link: TransferLink; data: FermentationData }>();
const { hass, admin, i18n } = useRecipeScreenUi();
const pending = ref(false);
const failed = ref(false);
const device = computed(() => resolveFermentation(props.data, props.link)?.device);
const linked = computed(() => hasFermentation(props.link));
const connectionReady = ref(0);
let mounted = true;
onScopeDispose(() => {
  mounted = false;
});
watch(
  () => hass.value?.connection,
  (connection, _, onCleanup) => {
    const ready = () => connectionReady.value++;
    connection?.addEventListener("ready", ready);
    onCleanup(() => connection?.removeEventListener("ready", ready));
  },
  { immediate: true },
);
watch(
  [admin, connectionReady, () => props.link.fermentation_batch_id],
  () => {
    if (admin.value && props.link.fermentation_batch_id && !linked.value) void act("recover");
  },
  { immediate: true },
);

async function act(action: "open" | "cancel" | "recover") {
  const client = hass.value;
  const origin = window.location.href;
  if (!client || !admin.value || pending.value) return;
  const request = (command: typeof action) =>
    callBreweryWS(client, {
      type: "brewery/brews/fermentation",
      batch_id: props.batchId,
      entry_id: props.link.id,
      action: command,
    });
  pending.value = true;
  if (action !== "recover") failed.value = false;
  try {
    let step = await request(action);
    if (action === "recover" || step.status === "linked" || step.status === "unconfirmed") return;
    if (step.status !== "form" || !step.flow_id || !client.callApi) throw new Error();
    const flowPath = () => `config/config_entries/flow/${encodeURIComponent(step.flow_id!)}`;
    const method = action === "cancel" ? "DELETE" : "GET";
    try {
      await client.callApi(method, flowPath());
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "status_code" in error &&
        error.status_code === 404
      ))
        throw error;
      step = await request(action === "cancel" ? "recover" : "open");
      if (step.status === "linked" || action === "cancel") return;
      if (step.status !== "form" || !step.flow_id) throw new Error();
      await client.callApi("GET", flowPath());
    }
    if (
      action === "open" &&
      mounted &&
      window.location.href === origin &&
      hass.value?.connection === client.connection
    ) {
      const search = new URLSearchParams(step.request_code ? { search: step.request_code } : {});
      history.pushState(null, "", `/config/integrations/integration/fermentation?${search}`);
      window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
    }
  } catch {
    if (action !== "recover") failed.value = true;
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <a
    v-if="linked && admin && device"
    :href="`/config/devices/device/${encodeURIComponent(device)}`"
    >{{ i18n.t("brew.fermentation.created") }}</a
  >
  <span v-else-if="linked">{{ i18n.t("brew.fermentation.no_data") }}</span>
  <template v-else-if="admin">
    <span v-if="!link.name">{{ i18n.t("brew.fermentation.name_first") }}</span>
    <template v-else>
      <ha-button appearance="plain" :disabled="pending" @click="act('open')">
        {{ i18n.t("brew.fermentation.create") }}
      </ha-button>
      <ha-button
        v-if="link.fermentation_batch_id"
        appearance="plain"
        :disabled="pending"
        @click="act('cancel')"
      >
        {{ i18n.t("brew.fermentation.cancel") }}
      </ha-button>
      <p class="flow-hint">{{ i18n.t("brew.fermentation.next_step") }}</p>
      <span v-if="failed" role="alert">{{ i18n.t("brew.fermentation.failed") }}</span>
    </template>
  </template>
</template>

<style scoped>
.flow-hint {
  margin: 0;
  overflow-wrap: anywhere;
}
</style>
