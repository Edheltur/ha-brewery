import { computed, shallowRef, watch, type Ref } from "vue";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import { useBrewState } from "../brew/use-brew-state";

export type BrewReport = Commands["brewery/brews/report"]["result"];

export type ReportSnapshot = { state: BrewState; report: BrewReport };

export function useBrewReport(
  hass: Ref<HomeAssistant | undefined>,
  batchId: string,
  onlineContext: Ref<boolean>,
  initial?: ReportSnapshot,
) {
  const {
    state,
    live,
    failure: stateFailure,
    loading,
    refresh,
  } = useBrewState(hass, batchId, onlineContext, initial?.state);
  const snapshot = shallowRef(initial);
  let first = initial;
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const mismatch = shallowRef(false);
  const reading = shallowRef(false);
  const retry = shallowRef(0);

  // Watch the retry value so a shallow ref cannot force a read on every state event.
  watch(
    [live, () => state.value?.revision, () => retry.value],
    async ([connected, revision], _, onCleanup) => {
      let disposed = false;
      onCleanup(() => (disposed = true));
      reading.value = false;
      failure.value = undefined;
      mismatch.value = false;
      const client = hass.value;
      if (!connected || revision === undefined || !client) return;
      const seed = first;
      first = undefined;
      if (seed?.state.revision === revision) return;
      reading.value = true;
      try {
        const result = await callBreweryWS(client, {
          type: "brewery/brews/report",
          batch_id: batchId,
        });
        const current = state.value;
        if (
          disposed ||
          !live.value ||
          !hass.value ||
          hass.value.connection !== client.connection ||
          current?.revision !== revision
        )
          return;
        if (result.batch_id !== batchId || result.revision !== revision) mismatch.value = true;
        else snapshot.value = { state: current, report: result };
      } catch (error) {
        if (disposed) return;
        const message = await breweryWsError(client, error);
        if (!disposed) failure.value = message;
      } finally {
        if (!disposed) reading.value = false;
      }
    },
    { immediate: true, flush: "sync" },
  );
  // Keep the accepted zone of the displayed snapshot while another revision loads.
  type Snapshot = NonNullable<typeof snapshot.value>;
  const displayReading = computed<{ pinned: Snapshot; shown: Snapshot } | undefined>((previous) => {
    const pinned = snapshot.value;
    const current = state.value;
    if (!pinned) return undefined;
    const retained = previous?.pinned === pinned ? previous : { pinned, shown: pinned };
    if (
      !current ||
      current.batch_id !== pinned.state.batch_id ||
      current.revision !== pinned.state.revision ||
      current.time_zone === retained.shown.state.time_zone
    ) {
      return retained;
    }
    return {
      pinned,
      shown: { ...pinned, state: { ...pinned.state, time_zone: current.time_zone } },
    };
  });
  return {
    snapshot: computed(() => displayReading.value?.shown),
    live,
    mismatch,
    failure: computed(() => stateFailure.value ?? failure.value),
    loading: computed(() => Boolean(hass.value) && (loading.value || reading.value)),
    refresh: () => {
      if (live.value && !mismatch.value) retry.value++;
      else refresh();
    },
  };
}
