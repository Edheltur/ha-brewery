<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { callBreweryWS } from "../websocket/home-assistant";
import {
  hasFermentation,
  resolveFermentation,
  type FermentationData,
  type TransferLink,
} from "./fermentation-data";
import MoreActions from "./more-actions.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ batchId: string; link: TransferLink; data: FermentationData }>();
const { hass, admin, i18n } = useRecipeScreenUi();
const linked = computed(() => hasFermentation(props.link));
const device = computed(() => resolveFermentation(props.data, props.link)?.device);
type Action = "open" | "cancel" | "recover";
type FlowState = Awaited<ReturnType<typeof requestStatus>>;
const flow = ref<FlowState>();
const status = computed(() => flow.value?.status);
const pending = ref<Action>();
const online = ref(false);
const failed = ref(false);
const readFailed = ref(false);
const canReopen = ref(false);
let readGeneration = 0;
let actionGeneration = 0;

function requestStatus(client: NonNullable<typeof hass.value>) {
  return callBreweryWS(client, {
    type: "brewery/brews/fermentation",
    batch_id: props.batchId,
    entry_id: props.link.id,
    action: "status",
  });
}

async function refresh() {
  const client = hass.value;
  const generation = ++readGeneration;
  if (!client || !admin.value || !online.value || linked.value || !props.link.name || pending.value)
    return;
  flow.value = undefined;
  readFailed.value = false;
  try {
    const result = await requestStatus(client);
    if (generation === readGeneration) {
      flow.value = result;
      if (result.status !== "unconfirmed") canReopen.value = false;
    }
  } catch {
    if (generation === readGeneration) readFailed.value = true;
  }
}

function invalidate() {
  readGeneration++;
  flow.value = undefined;
  readFailed.value = false;
}

watch(
  [
    () => hass.value?.connection,
    () => hass.value?.user?.id,
    admin,
    () => props.batchId,
    () => props.link.id,
  ],
  ([connection], _, onCleanup) => {
    const ready = () => {
      online.value = true;
      void refresh();
    };
    const disconnected = () => {
      online.value = false;
      actionGeneration++;
      pending.value = undefined;
      canReopen.value = false;
      invalidate();
    };
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    onCleanup(() => {
      disconnected();
      failed.value = false;
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
    if (connection?.connected !== false) ready();
  },
  { immediate: true, flush: "sync" },
);

watch(
  [() => hass.value?.connection, admin, linked, () => Boolean(props.link.name)],
  ([connection, authorized, saved, named], _, onCleanup) => {
    if (!connection || !authorized || saved || !named) return;
    let disposed = false;
    const stops: (() => Promise<void>)[] = [];
    function track(subscription: Promise<() => Promise<void>>) {
      void subscription
        .then((stop) => {
          if (disposed) void stop().catch(() => undefined);
          else stops.push(stop);
        })
        .catch(() => undefined);
    }
    track(
      connection.subscribeMessage<{ entry: { domain: string } }[]>(
        (updates) => {
          if (!disposed && updates.some(({ entry }) => entry.domain === "fermentation"))
            void refresh();
        },
        { type: "config_entries/subscribe" },
        { resubscribe: true },
      ),
    );
    track(
      connection.subscribeMessage<{ flow?: { handler: string }; type: string | null }[]>(
        (updates) => {
          if (
            !disposed &&
            updates.some(({ type, flow }) => type === "removed" || flow?.handler === "fermentation")
          )
            void refresh();
        },
        { type: "config_entries/flow/subscribe" },
        { resubscribe: true },
      ),
    );
    onCleanup(() => {
      disposed = true;
      for (const stop of stops) void stop().catch(() => undefined);
    });
  },
  { immediate: true },
);

watch([() => props.link.name, () => props.link.fermentation_batch_id, linked], refresh);
onScopeDispose(invalidate);

const primary = computed(() => {
  switch (status.value) {
    case "new":
      return { action: "open", label: "create" } as const;
    case "form":
      return { action: "open", label: "continue" } as const;
    case "entry_exists":
    case "unconfirmed":
      return { action: "recover", label: "recover" } as const;
    default:
      return undefined;
  }
});

async function act(action: Action) {
  const client = hass.value;
  const origin = window.location.href;
  if (!client || !online.value || !admin.value || pending.value || linked.value) return;
  const applicable =
    action === "cancel"
      ? status.value === "form"
      : primary.value?.action === action ||
        (action === "open" && status.value === "unconfirmed" && canReopen.value);
  if (!applicable) return;

  const generation = ++actionGeneration;
  pending.value = action;
  failed.value = false;
  readGeneration++;
  try {
    const step =
      flow.value?.status === "form" && action !== "recover"
        ? flow.value
        : await callBreweryWS(client, {
            type: "brewery/brews/fermentation",
            batch_id: props.batchId,
            entry_id: props.link.id,
            action,
          });
    if (generation !== actionGeneration) return;
    if (step.status === "linked") return;
    if (action === "recover" && step.status === "unconfirmed") {
      canReopen.value = true;
      return;
    }
    if (step.status !== "form" || !step.flow_id || !client.callApi) throw new Error();
    const flowPath = `config/config_entries/flow/${encodeURIComponent(step.flow_id)}`;
    await client.callApi(action === "cancel" ? "DELETE" : "GET", flowPath);
    if (generation !== actionGeneration) return;
    if (action === "cancel") canReopen.value = true;
    if (action === "open" && window.location.href === origin) {
      const search = new URLSearchParams(step.request_code ? { search: step.request_code } : {});
      history.pushState(null, "", `/config/integrations/integration/fermentation?${search}`);
      window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
    }
  } catch {
    if (generation === actionGeneration) failed.value = true;
  } finally {
    if (generation === actionGeneration) {
      pending.value = undefined;
      void refresh();
    }
  }
}
</script>

<template>
  <template v-if="linked || status === 'linked'">
    <a v-if="admin && device" :href="`/config/devices/device/${encodeURIComponent(device)}`">{{
      i18n.t("brew.fermentation.created")
    }}</a>
    <span v-else
      >{{ i18n.t("brew.fermentation.created") }} · {{ i18n.t("brew.fermentation.no_data") }}</span
    >
  </template>
  <template v-else-if="admin">
    <span v-if="!link.name">{{ i18n.t("brew.fermentation.name_first") }}</span>
    <template v-else>
      <div v-if="primary" class="flow-actions">
        <ha-button appearance="plain" :disabled="Boolean(pending)" @click="act(primary.action)">
          {{ i18n.t(`brew.fermentation.${primary.label}`) }}
        </ha-button>
        <MoreActions
          v-if="status === 'form' || (status === 'unconfirmed' && canReopen)"
          :disabled="Boolean(pending)"
          @select="act($event === 'cancel' ? 'cancel' : 'open')"
        >
          <ha-dropdown-item v-if="status === 'form'" value="cancel" :disabled="Boolean(pending)">
            {{ i18n.t("brew.fermentation.cancel") }}
          </ha-dropdown-item>
          <ha-dropdown-item v-else value="open" :disabled="Boolean(pending)">
            {{ i18n.t("brew.fermentation.reopen") }}
          </ha-dropdown-item>
        </MoreActions>
      </div>
      <p v-if="status === 'form'" class="flow-hint">{{ i18n.t("brew.fermentation.next_step") }}</p>
      <p v-else-if="status === 'entry_exists'" class="flow-hint">
        {{ i18n.t("brew.fermentation.awaiting_link") }}
      </p>
      <p v-else-if="status === 'unconfirmed'" class="flow-hint">
        {{ i18n.t("brew.fermentation.unknown") }}
      </p>
      <span v-else-if="status === 'unavailable'">{{
        i18n.t("brew.fermentation.unavailable")
      }}</span>
      <ha-button v-else-if="readFailed" appearance="plain" @click="refresh()">
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
      <span v-if="failed || readFailed" role="alert">{{ i18n.t("brew.fermentation.failed") }}</span>
    </template>
  </template>
</template>

<style scoped>
.flow-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}
.flow-actions > ha-button {
  justify-self: start;
  min-inline-size: 0;
  --ha-button-height: 44px;
}
.flow-actions > ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
.flow-actions > ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
}
.flow-hint {
  margin: 0;
  overflow-wrap: anywhere;
}
</style>
