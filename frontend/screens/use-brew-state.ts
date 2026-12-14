import { ref, shallowRef, watch, type Ref } from "vue";
import { relativeSeconds } from "../date-time-format";
import type { BrewState, Commands } from "../websocket/models.jsonschema";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";

export type BrewMutation = Commands["brewery/brews/execute"]["result"];
type MutationName = "execute" | "correct_entry" | "delete_entry" | "add_historical";
export type BrewRequest = {
  [Name in MutationName]: {
    type: `brewery/brews/${Name}`;
  } & Commands[`brewery/brews/${Name}`]["request"];
}[MutationName];

export function useBrewState(hass: Ref<HomeAssistant | undefined>, batchId: string) {
  const state = shallowRef<BrewState>();
  const live = ref(false);
  const loading = ref(true);
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const reload = ref(0);
  let generation = 0;

  function accept(snapshot: BrewState) {
    if (snapshot.batch_id !== batchId) return;
    const previous = state.value;
    if (previous && snapshot.revision < previous.revision) return;
    if (previous && snapshot.revision === previous.revision) {
      if (relativeSeconds(previous.observed_at, snapshot.observed_at) < 0) return;
      if (
        snapshot.observed_at === previous.observed_at &&
        JSON.stringify(snapshot) === JSON.stringify(previous)
      )
        return;
    }
    state.value = snapshot;
  }

  watch(
    [() => hass.value?.connection, () => Boolean(hass.value), reload],
    ([connection, available], _, onCleanup) => {
      let disposed = false;
      let unsubscribe: (() => Promise<void>) | undefined;

      function stop() {
        generation++;
        live.value = false;
        if (unsubscribe) void unsubscribe().catch(() => undefined);
        unsubscribe = undefined;
      }

      async function start() {
        stop();
        const epoch = generation;
        const client = hass.value;
        if (!client || disposed) return;
        loading.value = true;
        failure.value = undefined;
        try {
          if (connection) {
            const close = await connection.subscribeMessage<BrewState>(
              (snapshot) => {
                if (epoch !== generation || snapshot.batch_id !== batchId) return;
                accept(snapshot);
                live.value = true;
                loading.value = false;
              },
              { type: "brewery/brews/subscribe", batch_id: batchId },
              { resubscribe: false },
            );
            if (epoch === generation) unsubscribe = close;
            else void close().catch(() => undefined);
          } else {
            const snapshot = await callBreweryWS(client, {
              type: "brewery/brews/get",
              batch_id: batchId,
            });
            if (epoch !== generation) return;
            accept(snapshot);
            live.value = true;
            loading.value = false;
          }
        } catch (error) {
          const message = await breweryWsError(client, error);
          if (epoch !== generation) return;
          failure.value = message;
          loading.value = false;
        }
      }

      function disconnected() {
        stop();
        loading.value = false;
      }

      onCleanup(() => {
        disposed = true;
        connection?.removeEventListener("ready", start);
        connection?.removeEventListener("disconnected", disconnected);
        stop();
      });
      if (!available) return;
      connection?.addEventListener("ready", start);
      connection?.addEventListener("disconnected", disconnected);
      if (!connection || connection.connected) void start();
      else disconnected();
    },
    { immediate: true },
  );

  return { state, live, loading, failure, accept, refresh: () => reload.value++ };
}
