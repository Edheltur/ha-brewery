import { onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../../websocket/home-assistant";
import { hasFermentation } from "../../fermentation/fermentation-data";
import { fermentationPortions } from "../../fermentation/fermentation-portions";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { CatalogFailure } from "../../../shared/components/recipe-screen-ui";

type Batch = Commands["brewery/batches/get"]["result"];
type CreationPlan = Commands["brewery/batches/create_form"]["result"];

export type InitialRead = { kind: "batch"; result: Batch } | { kind: "form"; result: CreationPlan };

export function useBatchSession({
  id,
  recipeId,
  seededRead,
  hass,
  onlineContext,
  pending,
  deletionPending,
  editingVolumes,
  leaveAfterMissing,
  acceptBatchRead,
  keepReloadRequired,
  afterBatchRead,
  beforeCreationRead,
  afterCreationRead,
  beforeConflictRead,
  afterConflictRead,
  afterRefresh,
  onDisconnect,
}: {
  id?: string;
  recipeId: string;
  seededRead?: InitialRead;
  hass: Readonly<Ref<HomeAssistant | undefined>>;
  onlineContext: Readonly<Ref<boolean>>;
  pending: () => boolean;
  deletionPending: () => boolean;
  editingVolumes: () => boolean;
  leaveAfterMissing: () => void;
  keepReloadRequired?: () => boolean;
  acceptBatchRead?: (result: Batch, client: HomeAssistant) => boolean;
  afterBatchRead: (result: Batch) => void;
  beforeCreationRead: () => void;
  afterCreationRead: () => void;
  beforeConflictRead: () => boolean;
  afterConflictRead: () => Promise<void> | undefined;
  afterRefresh: (previous: Batch | undefined) => void;
  onDisconnect: () => void;
}) {
  const batch = shallowRef<Batch>();
  const batchTimeZone = ref<string>();
  const creationPlan = shallowRef<CreationPlan>();
  const running = ref(false);
  const refreshing = ref(false);
  const refreshingShopping = ref(false);
  const reloadRequired = ref(false);
  const failure = shallowRef<CatalogFailure>();
  const reason = ref<"invalid_date" | "conflict" | "outdated">();
  let disposed = false;
  let connectionEpoch = 0;
  let refreshOnIdle = false;
  const confirmedFermentation = new Set<string>();
  watch(
    [() => hass.value?.user?.id, () => hass.value?.user?.is_admin],
    () => confirmedFermentation.clear(),
    { flush: "sync" },
  );
  let refreshToken: symbol | undefined;
  onScopeDispose(() => {
    disposed = true;
  });

  let initialRead = seededRead;

  async function read(
    client: HomeAssistant,
    preserveForm = false,
    limitBatchRead = (request: Promise<Batch>) => request,
  ) {
    if (!onlineContext.value || disposed) return false;
    client = hass.value ?? client;
    const epoch = connectionEpoch;
    if (!preserveForm) reloadRequired.value = true;
    const user = client.user;
    const seed = initialRead;
    initialRead = undefined;
    if (id) {
      const result =
        seed?.kind === "batch"
          ? seed.result
          : await limitBatchRead(
              callBreweryWS(client, { type: "brewery/batches/get", batch_id: id }),
            );
      if (disposed || epoch !== connectionEpoch || user?.id !== hass.value?.user?.id) return false;
      if (acceptBatchRead && !acceptBatchRead(result, client)) return false;
      batchTimeZone.value = client.config?.time_zone ?? "UTC";
      batch.value = result;
      afterBatchRead(result);
    } else {
      const result =
        seed?.kind === "form"
          ? seed.result
          : await callBreweryWS(client, {
              type: "brewery/batches/create_form",
              recipe_id: recipeId,
            });
      if (disposed || epoch !== connectionEpoch) return false;
      beforeCreationRead();
      creationPlan.value = result;
      afterCreationRead();
    }
    reloadRequired.value = keepReloadRequired?.() ?? false;
    return true;
  }

  async function run(
    action: (client: HomeAssistant) => Promise<void>,
    loading = false,
    localFailure?: (message: CatalogFailure) => void,
  ) {
    const client = hass.value;
    if (!onlineContext.value || !client || running.value || (!loading && pending())) return;
    const token = loading ? Symbol() : undefined;
    if (token) refreshToken = token;
    running.value = true;
    refreshing.value = loading;
    refreshingShopping.value = reloadRequired.value || loading;
    const epoch = connectionEpoch;
    failure.value = undefined;
    reason.value = undefined;
    try {
      await action(client);
    } catch (error) {
      if (disposed || epoch !== connectionEpoch) return;
      const errorCode = wsErrorCode(error);
      if (id && errorCode === "batch_not_found") {
        leaveAfterMissing();
        return;
      }
      if (
        editingVolumes() &&
        (errorCode === "planning_conflict" || errorCode === "water_plan_outdated")
      )
        reloadRequired.value = true;
      const message = await breweryWsError(client, error);
      if (disposed || epoch !== connectionEpoch) return;
      if (localFailure) localFailure(message);
      else failure.value = message;
      if (
        errorCode === "planning_conflict" ||
        errorCode === "hop_plan_outdated" ||
        errorCode === "milling_selection_outdated" ||
        errorCode === "water_plan_outdated" ||
        errorCode === "recipe_scale_outdated"
      ) {
        if (errorCode === "planning_conflict" || errorCode === "water_plan_outdated")
          reason.value = errorCode === "planning_conflict" ? "conflict" : "outdated";
        const preserveForm = beforeConflictRead();
        try {
          const accepted = await read(client, preserveForm);
          if (accepted && !disposed && epoch === connectionEpoch && preserveForm) {
            const preview = afterConflictRead();
            if (preview) await preview;
          }
        } catch (readError) {
          if (disposed || epoch !== connectionEpoch) return;
          reloadRequired.value = true;
          if (wsErrorCode(readError) === "batch_not_found") leaveAfterMissing();
        }
      }
    } finally {
      if (!token || token === refreshToken) {
        refreshToken = undefined;
        running.value = false;
        refreshing.value = false;
        refreshingShopping.value = false;
        refreshIfIdle();
      }
    }
  }

  function refreshIfIdle() {
    if (
      disposed ||
      running.value ||
      !onlineContext.value ||
      hass.value?.connection?.connected === false
    )
      return;
    if (!refreshOnIdle && !confirmedFermentation.size) return;
    const brew = batch.value?.batch.brew;
    if (confirmedFermentation.size && brew && "journal" in brew) {
      for (const link of fermentationPortions(brew.journal)) {
        if (hasFermentation(link)) confirmedFermentation.delete(link.id);
      }
    }
    const linkedSnapshotRequired = confirmedFermentation.size > 0;
    const needed = refreshOnIdle || linkedSnapshotRequired;
    // Keep the existing Retry available if this read fails or is rejected by the write guard.
    if (linkedSnapshotRequired) reloadRequired.value = true;
    refreshOnIdle = false;
    confirmedFermentation.clear();
    if (needed) void run(refresh, true);
  }

  function refreshFermentation(ids: readonly string[]) {
    for (const id of ids) confirmedFermentation.add(id);
    refreshIfIdle();
  }

  function retryReload() {
    void run(refresh, true);
  }

  async function refresh(client: HomeAssistant) {
    const epoch = connectionEpoch;
    const previous = batch.value;
    const accepted = await read(client, true);
    if (!accepted || disposed || epoch !== connectionEpoch) return;
    afterRefresh(previous);
  }

  function connect() {
    watch(
      [onlineContext, () => hass.value?.connection],
      ([enabled, connection], _, onCleanup) => {
        if (!enabled) return;
        function disconnected() {
          connectionEpoch++;
          onDisconnect();
          refreshOnIdle = false;
          reloadRequired.value = true;
          // Reads may finish after a replacement. A fresh read needn't wait for
          // an obsolete response, while a submitted mutation retains the barrier.
          if (refreshToken) {
            refreshToken = undefined;
            running.value = false;
            refreshing.value = false;
            refreshingShopping.value = false;
          }
        }
        function ready() {
          if (deletionPending()) return;
          if (refreshToken) return;
          reloadRequired.value = true;
          if (running.value) refreshOnIdle = true;
          else void run(refresh, true);
        }
        connection?.addEventListener("ready", ready);
        connection?.addEventListener("disconnected", disconnected);
        onCleanup(() => {
          disconnected();
          connection?.removeEventListener("ready", ready);
          connection?.removeEventListener("disconnected", disconnected);
        });
        if (!connection || connection.connected) {
          ready();
        } else disconnected();
      },
      { immediate: true, flush: "sync" },
    );
  }

  return {
    batch,
    batchTimeZone,
    creationPlan,
    running,
    refreshing,
    refreshingShopping,
    reloadRequired,
    failure,
    reason,
    read,
    run,
    retryReload,
    refreshFermentation,
    refresh,
    refreshWhenIdle() {
      refreshOnIdle = true;
    },
    connect,
    get connectionEpoch() {
      return connectionEpoch;
    },
    get disposed() {
      return disposed;
    },
  };
}
