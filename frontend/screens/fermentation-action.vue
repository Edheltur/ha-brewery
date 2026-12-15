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
const recoverable = computed(
  () => admin.value && !!props.link.fermentation_batch_id && !linked.value,
);
let mounted = true;
let recoverAfterPending = false;
onScopeDispose(() => {
  mounted = false;
});

function recover() {
  if (!mounted || !recoverable.value || hass.value?.connection?.connected === false) return;
  if (pending.value) recoverAfterPending = true;
  else void act("recover");
}

watch(
  [() => hass.value?.connection, recoverable],
  ([connection, eligible], _, onCleanup) => {
    if (!eligible) return;
    let disposed = false;
    let unsubscribe: (() => Promise<void>) | undefined;
    connection?.addEventListener("ready", recover);
    if (connection) {
      void connection
        .subscribeMessage<{ type: null | string; entry: { domain: string } }[]>(
          (updates) => {
            if (
              !disposed &&
              updates.some(
                ({ type, entry }) =>
                  (type === null || type === "added") && entry.domain === "fermentation",
              )
            )
              recover();
          },
          { type: "config_entries/subscribe" },
          { resubscribe: true },
        )
        .then((stop) => {
          if (disposed) void stop().catch(() => undefined);
          else unsubscribe = stop;
        })
        .catch(() => undefined);
    }
    recover();
    onCleanup(() => {
      disposed = true;
      connection?.removeEventListener("ready", recover);
      void unsubscribe?.().catch(() => undefined);
    });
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
  failed.value = false;
  try {
    const step = await request(action);
    if (step.status === "unavailable") throw new Error();
    if (action === "recover" || step.status === "linked" || step.status === "unconfirmed") return;
    if (step.status !== "form" || !step.flow_id || !client.callApi) throw new Error();
    const flowPath = `config/config_entries/flow/${encodeURIComponent(step.flow_id)}`;
    const method = action === "cancel" ? "DELETE" : "GET";
    try {
      await client.callApi(method, flowPath);
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "status_code" in error &&
        error.status_code === 404
      ))
        throw error;
      const recovered = await request("recover");
      if (recovered.status !== "linked" && action === "open") failed.value = true;
      return;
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
    failed.value = true;
  } finally {
    pending.value = false;
    if (recoverAfterPending) {
      recoverAfterPending = false;
      recover();
    }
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
      <ha-button v-if="recoverable" appearance="plain" :disabled="pending" @click="act('recover')">
        {{ i18n.t("brew.fermentation.recover") }}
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
