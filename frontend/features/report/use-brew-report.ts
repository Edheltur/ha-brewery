import { computed, onScopeDispose, shallowRef, watch, type Ref } from "vue";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../websocket/home-assistant";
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
  const fresh = shallowRef<ReportSnapshot>();
  const calculation = shallowRef<"pending" | "checking">();
  const calculationNotice = shallowRef<string>();
  let appliedCalculation = false;
  const user = () => hass.value?.user?.id ?? Boolean(hass.value?.user);
  const admin = () => hass.value?.user?.is_admin;
  const connection = () => hass.value?.connection;
  let cancelCalculation: (() => void) | undefined;

  function reconcile() {
    calculation.value = "checking";
    fresh.value = undefined;
    if (live.value) refresh();
  }

  watch(
    [live, user, admin, connection],
    () => {
      if (calculation.value !== "pending") return;
      cancelCalculation?.();
      calculationNotice.value = "outcome_unknown";
      reconcile();
    },
    { flush: "sync" },
  );
  onScopeDispose(() => cancelCalculation?.());
  const failure = shallowRef<Awaited<ReturnType<typeof breweryWsError>>>();
  const mismatch = shallowRef(false);
  const reading = shallowRef(false);
  const retry = shallowRef(0);

  // Watch the retry value so a shallow ref cannot force a read on every state event.
  watch(
    [live, () => state.value?.revision, () => retry.value, user, admin, connection],
    async ([connected, revision], _, onCleanup) => {
      let disposed = false;
      onCleanup(() => (disposed = true));
      fresh.value = undefined;
      reading.value = false;
      failure.value = undefined;
      mismatch.value = false;
      const client = hass.value;
      if (!connected || revision === undefined || !client) return;
      const seed = first;
      first = undefined;
      if (seed?.state.revision === revision && !seed.report.factual_ibu?.calculation?.action) {
        fresh.value = seed;
        return;
      }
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
        else {
          const next = { state: current, report: result };
          snapshot.value = next;
          fresh.value = next;
          if (calculation.value === "checking") {
            calculation.value = undefined;
            if (appliedCalculation) calculationNotice.value = undefined;
            appliedCalculation = false;
          }
          const status = result.factual_ibu?.actual?.status;
          if (
            calculation.value !== "pending" &&
            calculationNotice.value === "outcome_unknown" &&
            (status === "complete" || status === "partial")
          ) {
            calculationNotice.value = undefined;
          }
        }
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
  const action = computed(() => {
    const current = fresh.value;
    if (
      calculation.value ||
      !live.value ||
      !hass.value?.user ||
      !current ||
      current.state.revision !== state.value?.revision ||
      current.report.stage !== "completed"
    )
      return undefined;
    return current.report.factual_ibu?.calculation?.action ?? undefined;
  });

  async function calculate() {
    const client = hass.value;
    const revision = fresh.value?.report.revision;
    if (!client || revision === undefined || !action.value) return;
    appliedCalculation = false;
    calculation.value = "pending";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const stop = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 15_000);
      cancelCalculation = () => {
        cancelled = true;
        resolve(undefined);
      };
    });
    try {
      const result = await Promise.race([
        callBreweryWS(client, {
          type: "brewery/brews/calculate_factual_ibu",
          batch_id: batchId,
          expected_revision: revision,
        }),
        stop,
      ]);
      if (cancelled) return;
      if (result?.outcome === "applied") appliedCalculation = true;
      if (!result) calculationNotice.value = "outcome_unknown";
      else if (result.outcome === "revision_conflict")
        calculationNotice.value = "revision_conflict";
      else if (result.outcome === "unavailable" && revision === state.value?.revision)
        calculationNotice.value = result.reason;
    } catch (error) {
      if (cancelled) return;
      const code = wsErrorCode(error);
      calculationNotice.value =
        typeof code === "string" && code !== "disconnected" && code !== "connection_lost"
          ? "request_failed"
          : "outcome_unknown";
    } finally {
      clearTimeout(timer);
      cancelCalculation = undefined;
      if (!cancelled) reconcile();
    }
  }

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
    action,
    stale: computed(
      () =>
        !live.value || snapshot.value?.report.revision !== state.value?.revision || mismatch.value,
    ),
    calculate,
    calculation: computed(() =>
      calculation.value === "checking" && !(loading.value || reading.value)
        ? undefined
        : calculation.value,
    ),
    reconciling: computed(() => calculation.value === "checking"),
    calculationNotice,
    mismatch,
    failure: computed(() => stateFailure.value ?? failure.value),
    loading: computed(() => Boolean(hass.value) && (loading.value || reading.value)),
    refresh: () => {
      if (live.value && !mismatch.value) retry.value++;
      else refresh();
    },
  };
}
