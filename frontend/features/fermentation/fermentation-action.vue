<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import {
  computed,
  onBeforeUpdate,
  onMounted,
  onScopeDispose,
  onUpdated,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { callBreweryWS } from "../../websocket/home-assistant";
import {
  hasFermentation,
  resolveFermentation,
  type FermentationData,
  type TransferLink,
} from "./fermentation-data";
import HaDestination from "../../shared/ha/ha-destination.vue";
import { fermentationReturn } from "./fermentation-return";
import MoreActions from "../../shared/components/more-actions.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = withDefaults(
  defineProps<{ batchId: string; link: TransferLink; data: FermentationData; visible?: boolean }>(),
  { visible: true },
);
const emit = defineEmits<{ linked: [] }>();
const { hass, admin, i18n, onlineContext, navigationIdentity, ownsNavigationIdentity } =
  useRecipeScreenUi();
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
const reading = ref(false);
const busy = computed(() => reading.value || Boolean(pending.value));
const blocked = computed(() => !online.value || busy.value || readFailed.value);
const row = useTemplateRef<HTMLElement>("row");
const primaryButton = useTemplateRef<HTMLElement>("primaryButton");
let previousFocus: Element | null = null;
const fallbackFocused = ref(false);

onBeforeUpdate(() => {
  const root = row.value?.getRootNode() as Document | ShadowRoot | undefined;
  const active = root?.activeElement ?? null;
  previousFocus = row.value?.contains(active) ? active : null;
});

function focusTarget() {
  const primary = primaryButton.value;
  return primary?.getAttribute("aria-disabled") === "false"
    ? primary
    : row.value?.querySelector<HTMLElement>(".ha-destination:not([disabled])");
}

onUpdated(async () => {
  const host = row.value;
  if (!host) return;
  const root = host.getRootNode() as Document | ShadowRoot;
  const document = host.ownerDocument;
  if (
    previousFocus &&
    (!root.activeElement || root.activeElement === document.body) &&
    document.activeElement === document.body
  ) {
    host.focus({ preventScroll: true });
    fallbackFocused.value = root.activeElement === host;
  }

  const target = focusTarget();
  if (!target || !fallbackFocused.value || root.activeElement !== host) return;

  const context = [props.batchId, props.link.id, hass.value?.user?.id];
  await (target as HTMLElement & { updateComplete?: Promise<unknown> }).updateComplete;
  if (
    !fallbackFocused.value ||
    !onlineContext.value ||
    !host.isConnected ||
    root.activeElement !== host ||
    target !== focusTarget() ||
    context[0] !== props.batchId ||
    context[1] !== props.link.id ||
    context[2] !== hass.value?.user?.id
  )
    return;

  const control = target.shadowRoot?.querySelector<HTMLButtonElement>('button[part~="base"]');
  (control ?? target).focus({ preventScroll: true });
});
const canReopen = ref(false);
let refreshOnShow = false;
watch(
  () => props.visible,
  (visible) => {
    if (!visible || (!refreshOnShow && !matchingReturn())) return;
    if (status.value === "linked") refreshOnShow = false;
    else void refresh();
  },
);
let readGeneration = 0;
let returnReadGeneration: number | undefined;
let actionGeneration = 0;

function requestStatus(client: NonNullable<typeof hass.value>) {
  return callBreweryWS(client, {
    type: "brewery/brews/fermentation",
    batch_id: props.batchId,
    entry_id: props.link.id,
    action: "status",
  });
}

function matchingReturn() {
  const intent = fermentationReturn.intent;
  if (
    navigationIdentity &&
    ownsNavigationIdentity() &&
    intent?.origin === window.location.href &&
    intent.actor === hass.value?.user?.id &&
    intent.navigationIdentity === navigationIdentity &&
    intent.batch === props.batchId &&
    intent.portion === props.link.id
  )
    return intent;
}

async function refresh() {
  if (props.visible === false) {
    refreshOnShow = true;
    return;
  }
  refreshOnShow = false;
  if (returnReadGeneration === readGeneration) return;
  const client = hass.value;
  const intent = matchingReturn();
  if (intent && linked.value) fermentationReturn.intent = undefined;
  const generation = ++readGeneration;
  if (
    !onlineContext.value ||
    !client ||
    !admin.value ||
    !online.value ||
    linked.value ||
    !props.link.name ||
    pending.value
  )
    return;
  if (
    fermentationReturn.intent &&
    fermentationReturn.intent.navigationIdentity === navigationIdentity &&
    fermentationReturn.intent.actor !== client.user?.id
  )
    fermentationReturn.intent = undefined;
  if (intent) {
    fermentationReturn.intent = undefined;
    fermentationReturn.claim = intent;
    returnReadGeneration = generation;
  }
  let recoverIdentity: string | undefined;
  reading.value = true;
  try {
    const result = await requestStatus(client);
    if (generation === readGeneration) {
      const confirmed = result.status === "linked" && status.value !== "linked";
      flow.value = result;
      readFailed.value = false;
      if (confirmed) emit("linked");
      if (
        intent &&
        props.visible &&
        window.location.href === intent.origin &&
        result.status === "entry_exists" &&
        result.fermentation_batch_id === intent.identity &&
        (!props.link.fermentation_batch_id || props.link.fermentation_batch_id === intent.identity)
      ) {
        recoverIdentity = intent.identity;
      }
      if (result.status !== "unconfirmed") canReopen.value = false;
    }
  } catch {
    if (generation === readGeneration) readFailed.value = true;
  } finally {
    if (returnReadGeneration === generation) returnReadGeneration = undefined;
    if (generation === readGeneration) reading.value = false;
  }
  if (intent && fermentationReturn.claim === intent) {
    fermentationReturn.claim = undefined;
    if (recoverIdentity && ownsNavigationIdentity()) void act("recover", recoverIdentity);
  }
}

function invalidate() {
  readGeneration++;
  reading.value = false;
}

function disconnect() {
  online.value = false;
  actionGeneration++;
  pending.value = undefined;
  canReopen.value = false;
  invalidate();
}

watch(
  [() => hass.value?.user?.id, admin, () => props.batchId, () => props.link.id],
  (_, previous) => {
    if (
      fermentationReturn.intent?.navigationIdentity === navigationIdentity &&
      fermentationReturn.intent &&
      (fermentationReturn.intent.actor !== hass.value?.user?.id ||
        !admin.value ||
        (fermentationReturn.intent.batch === previous[2] &&
          fermentationReturn.intent.portion === previous[3] &&
          (fermentationReturn.intent.batch !== props.batchId ||
            fermentationReturn.intent.portion !== props.link.id)))
    )
      fermentationReturn.intent = undefined;
    flow.value = undefined;
    readFailed.value = false;
    failed.value = false;
    disconnect();
    online.value = Boolean(hass.value && hass.value.connection?.connected !== false);
    void refresh();
  },
  { flush: "sync" },
);

watch(
  [() => hass.value?.connection, onlineContext],
  ([connection, attached], _, onCleanup) => {
    if (!attached) return;
    const ready = () => {
      online.value = true;
      void refresh();
    };
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnect);
    onCleanup(() => {
      disconnect();
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnect);
    });
    if (connection?.connected !== false) ready();
  },
  { immediate: true, flush: "sync" },
);

// Keep the event owner across views on the same connection. Start it again
// after reconnect only when one of those views is visible.
const observeFlow = computed<boolean>(
  (observed) => online.value && (props.visible || observed === true),
);
watch(
  [
    () => hass.value?.connection,
    admin,
    linked,
    () => Boolean(props.link.name),
    onlineContext,
    observeFlow,
  ],
  ([connection, authorized, saved, named, attached, observing], _, onCleanup) => {
    if (!attached || !connection || !authorized || saved || !named || !observing) return;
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
        { resubscribe: false },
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
        { resubscribe: false },
      ),
    );
    onCleanup(() => {
      disposed = true;
      for (const stop of stops) void stop().catch(() => undefined);
    });
  },
  { immediate: true, flush: "sync" },
);

watch([() => props.link.name, () => props.link.fermentation_batch_id, linked], refresh);
function checkReturn() {
  if (matchingReturn()) void refresh();
}
onMounted(() => {
  window.addEventListener("focus", checkReturn);
  window.addEventListener("popstate", checkReturn);
  window.addEventListener("location-changed", checkReturn);
});
onScopeDispose(() => {
  invalidate();
  actionGeneration++;
  window.removeEventListener("focus", checkReturn);
  window.removeEventListener("popstate", checkReturn);
  window.removeEventListener("location-changed", checkReturn);
});

const feedback = computed(() => {
  if (!online.value) return "offline";
  if (readFailed.value) return "status_failed";
  if (failed.value) return "failed";
  return undefined;
});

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

function selectMoreAction(value: string) {
  if (value === "cancel" && status.value === "form") void act("cancel");
  if (value === "open" && status.value === "unconfirmed" && canReopen.value) void act("open");
}

async function act(action: Action, expectedIdentity?: string) {
  const client = hass.value;
  const origin = window.location.href;
  if (!onlineContext.value || !client || blocked.value || !admin.value || linked.value) return;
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
            ...(action === "open" && { language: client.language }),
            ...(expectedIdentity && { expected_identity: expectedIdentity }),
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
    if (action === "open" && props.visible && window.location.href === origin) {
      fermentationReturn.intent = undefined;
      fermentationReturn.claim = undefined;
      if (
        navigationIdentity &&
        ownsNavigationIdentity() &&
        client.user?.id &&
        step.fermentation_batch_id
      ) {
        fermentationReturn.intent = {
          origin,
          navigationIdentity,
          actor: client.user.id,
          batch: props.batchId,
          portion: props.link.id,
          identity: step.fermentation_batch_id,
        };
      }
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
const showAction = useDelayedPending(() => pending.value && pending.value !== "cancel");
</script>

<template>
  <div
    ref="row"
    class="fermentation-action"
    :aria-busy="busy"
    tabindex="-1"
    @blur.self="fallbackFocused = false"
  >
    <template v-if="linked || status === 'linked'">
      <slot v-if="linked && $slots.linked" name="linked" />
      <HaDestination
        v-else-if="linked && admin && device"
        :path="`/config/devices/device/${encodeURIComponent(device)}`"
        icon="mdi:check"
        success
      >
        {{ i18n.t("brew.fermentation.device") }}
      </HaDestination>
      <span v-else>
        {{ i18n.t("brew.fermentation.created") }} · {{ i18n.t("brew.fermentation.no_data") }}
      </span>
    </template>
    <template v-else-if="admin">
      <span v-if="!link.name">{{ i18n.t("brew.fermentation.name_first") }}</span>
      <template v-else>
        <div v-if="primary || readFailed" class="flow-actions">
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            ref="primaryButton"
            appearance="plain"
            :aria-disabled="readFailed ? !online || busy : blocked"
            :loading.prop="showAction && pending !== 'cancel'"
            @click="readFailed ? online && !busy && refresh() : primary && act(primary.action)"
          >
            <ha-icon
              slot="start"
              :icon="readFailed || primary?.action === 'recover' ? 'mdi:refresh' : 'mdi:plus'"
              aria-hidden="true"
            />
            {{
              readFailed
                ? i18n.t("ui.actions.retry")
                : primary && i18n.t(`brew.fermentation.${primary.label}`)
            }}
          </ha-button>
          <MoreActions
            v-if="status === 'form' || (status === 'unconfirmed' && canReopen)"
            :disabled="false"
            :pending="pending === 'cancel'"
            @select="selectMoreAction"
          >
            <ha-dropdown-item v-if="status === 'form'" value="cancel" :disabled="blocked">
              {{ i18n.t("brew.fermentation.cancel") }}
            </ha-dropdown-item>
            <ha-dropdown-item v-else value="open" :disabled="blocked">
              {{ i18n.t("brew.fermentation.reopen") }}
            </ha-dropdown-item>
          </MoreActions>
        </div>
        <div class="flow-feedback" role="status">
          <span v-if="feedback">{{ i18n.t(`brew.fermentation.${feedback}`) }}</span>
          <span v-else-if="status === 'form'">{{ i18n.t("brew.fermentation.next_step") }}</span>
          <span v-else-if="status === 'entry_exists'">
            {{ i18n.t("brew.fermentation.awaiting_link") }}
          </span>
          <span v-else-if="status === 'unconfirmed'">{{
            i18n.t("brew.fermentation.unknown")
          }}</span>
          <span v-else-if="status === 'unavailable'">{{
            i18n.t("brew.fermentation.unavailable")
          }}</span>
        </div>
      </template>
    </template>
  </div>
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
}
.flow-feedback {
  padding-inline-start: var(--ha-space-3, 12px);
  display: flex;
  align-items: baseline;
  gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.flow-actions > ha-button[aria-disabled="true"] {
  opacity: 0.6;
  cursor: default;
}
</style>
