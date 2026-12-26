import { inject, ref, shallowRef, watch, type Ref } from "vue";
import { relativeSeconds } from "../../shared/formatting/date-time-format";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../websocket/home-assistant";

import { missingBatchRoute } from "./card-navigation-context";

export type BrewMutation = Commands["brewery/brews/execute"]["result"];
type MutationName =
  | "execute"
  | "correct_entry"
  | "delete_entry"
  | "add_historical"
  | "apply_hop_refinement"
  | "reset_hop_refinement";
export type BrewRequest = {
  [Name in MutationName]: {
    type: `brewery/brews/${Name}`;
  } & Commands[`brewery/brews/${Name}`]["request"];
}[MutationName];

export function useBrewState(
  hass: Ref<HomeAssistant | undefined>,
  batchId: string,
  onlineContext: Ref<boolean>,
  initial?: BrewState,
) {
  const missingBatch = inject(missingBatchRoute, undefined);
  const state = shallowRef(initial);
  let first = initial;
  const live = ref(false);
  const loading = ref(true);
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const reload = ref(0);
  let generation = 0;
  let closing: Promise<void> | undefined;

  function accept(snapshot: BrewState) {
    if (snapshot.batch_id !== batchId) return false;
    const previous = state.value;
    if (previous && snapshot.revision < previous.revision) return false;
    if (previous && snapshot.revision === previous.revision) {
      if (relativeSeconds(previous.observed_at, snapshot.observed_at) < 0) return false;
      if (
        snapshot.observed_at === previous.observed_at &&
        JSON.stringify(snapshot) === JSON.stringify(previous)
      )
        return true;
    }
    state.value = snapshot;
    return true;
  }

  watch(
    [() => hass.value?.connection, onlineContext, reload],
    ([connection, available], _, onCleanup) => {
      let disposed = false;
      let subscription: Promise<() => Promise<void>> | undefined;
      let unsubscribe: (() => Promise<void>) | undefined;
      let running = false;

      function stop() {
        generation++;
        live.value = false;
        running = false;
        const previous = subscription;
        subscription = undefined;
        if (!previous) return;
        const closed = (unsubscribe ? unsubscribe() : previous.then((close) => close())).catch(
          () => undefined,
        );
        unsubscribe = undefined;
        if (!connection?.connected) return;
        const pending = Promise.all([closing, closed]).then(() => {
          if (closing === pending) closing = undefined;
        });
        closing = pending;
      }

      async function start() {
        if (running) return;
        running = true;
        const epoch = ++generation;
        const client = hass.value;
        if (!client || disposed) return;
        loading.value = true;
        failure.value = undefined;
        try {
          const seed = first;
          first = undefined;
          if (connection) {
            if (closing) await closing;
            if (epoch !== generation) return;
            subscription = connection.subscribeMessage<BrewState>(
              (snapshot) => {
                if (epoch !== generation || !accept(snapshot)) return;
                live.value = true;
                loading.value = false;
              },
              { type: "brewery/brews/subscribe", batch_id: batchId },
              { resubscribe: false },
            );
            const stop = await subscription;
            if (epoch === generation) unsubscribe = stop;
          } else {
            const snapshot =
              seed ??
              (await callBreweryWS(client, {
                type: "brewery/brews/get",
                batch_id: batchId,
              }));
            if (epoch !== generation) return;
            live.value = accept(snapshot);
            loading.value = false;
          }
        } catch (error) {
          if (epoch !== generation) return;
          live.value = false;
          if (missingBatch) {
            let code = wsErrorCode(error);
            // The brew endpoint reports both an unstarted batch and an absent batch this way.
            if (code === "brew_not_started") {
              try {
                await callBreweryWS(client, { type: "brewery/batches/get", batch_id: batchId });
              } catch (readError) {
                code = wsErrorCode(readError);
              }
            }
            if (epoch !== generation) return;
            if (code === "batch_not_found") {
              missingBatch(batchId);
              return;
            }
          }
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
      if (!available) {
        loading.value = false;
        return;
      }
      connection?.addEventListener("ready", start);
      connection?.addEventListener("disconnected", disconnected);
      if (!connection || connection.connected) void start();
      else disconnected();
    },
    { immediate: true, flush: "sync" },
  );

  return { state, live, loading, failure, accept, refresh: () => reload.value++ };
}
