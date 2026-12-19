import { computed, shallowRef, watch, type Ref } from "vue";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { BrewState, Commands } from "../websocket/models.jsonschema";
import { useBrewState } from "./use-brew-state";

export type BrewReport = Commands["brewery/brews/report"]["result"];

export function useBrewReport(
  hass: Ref<HomeAssistant | undefined>,
  batchId: string,
  onlineContext: Ref<boolean>,
) {
  const {
    state,
    live,
    failure: stateFailure,
    loading,
    refresh,
  } = useBrewState(hass, batchId, onlineContext);
  const snapshot = shallowRef<{ state: BrewState; report: BrewReport }>();
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const mismatch = shallowRef(false);
  const reading = shallowRef(false);
  const retry = shallowRef(0);

  watch(
    [live, () => state.value?.revision, retry],
    async ([connected, revision], _, onCleanup) => {
      let disposed = false;
      onCleanup(() => (disposed = true));
      reading.value = false;
      failure.value = undefined;
      mismatch.value = false;
      const client = hass.value;
      if (!connected || revision === undefined || !client) return;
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
  return {
    snapshot,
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
