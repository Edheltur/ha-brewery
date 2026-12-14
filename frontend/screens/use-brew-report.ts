import { computed, shallowRef, watch, type Ref } from "vue";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import { useBrewState } from "./use-brew-state";

export type BrewReport = Commands["brewery/brews/report"]["result"];

export function useBrewReport(hass: Ref<HomeAssistant | undefined>, batchId: string) {
  const { state, live, failure: stateFailure, loading, refresh } = useBrewState(hass, batchId);
  const report = shallowRef<BrewReport>();
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const mismatch = shallowRef(false);

  const snapshot = computed(() => {
    const current = state.value;
    const result = report.value;
    if (
      live.value &&
      current &&
      result?.batch_id === batchId &&
      result.revision === current.revision
    )
      return { state: current, report: result };
  });

  watch(
    [live, () => state.value?.revision],
    async ([connected, revision], _, onCleanup) => {
      let disposed = false;
      onCleanup(() => (disposed = true));
      report.value = undefined;
      failure.value = undefined;
      mismatch.value = false;
      const client = hass.value;
      if (!connected || revision === undefined || !client) return;
      try {
        const result = await callBreweryWS(client, {
          type: "brewery/brews/report",
          batch_id: batchId,
        });
        if (disposed || !live.value || state.value?.revision !== revision) return;
        if (result.batch_id !== batchId || result.revision !== revision) mismatch.value = true;
        else report.value = result;
      } catch (error) {
        if (disposed) return;
        const message = await breweryWsError(client, error);
        if (!disposed) failure.value = message;
      }
    },
    { immediate: true, flush: "sync" },
  );
  return {
    snapshot,
    live,
    mismatch,
    failure: computed(() => stateFailure.value ?? failure.value),
    loading: computed(
      () => loading.value || (live.value && !snapshot.value && !failure.value && !mismatch.value),
    ),
    refresh,
  };
}
