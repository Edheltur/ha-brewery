import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import {
  PassportReadTimeout,
  readPassportDeadline,
  samePassportValue,
} from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { callBreweryWS, wsErrorCode } from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";
import type { HopWriteRef } from "./hop-write-receipt";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"];
type Range = Commands["brewery/batches/calculate_current_hop_range"];
type Request = Omit<Calculation["request"], "type">;

export function useHopCalculation(
  session: ReturnType<typeof useBatchSession>,
  base: Ref<Batch | undefined>,
  calculationRequest: Ref<Request | undefined>,
  blocked: Ref<boolean>,
  attempted: HopWriteRef,
  requireReadback: () => void,
  searchContext: Ref<string>,
  canSearch: Ref<boolean>,
  applyGrams: (grams: readonly (number | null)[]) => boolean,
) {
  const { hass } = useRecipeScreenUi();
  const calculation = shallowRef<Calculation["result"]>();
  const calculationError = ref<"failed" | "timeout">();
  const searchError = ref<"failed" | "timeout">();
  const calculationStale = ref(false);
  const recommendation = shallowRef<Calculation["result"]["recommendation"]>();
  const previewScheduled = ref(false);
  const calculationPending = ref<"preview" | "search">();
  const currentRange = shallowRef<Range["result"]>();
  const rangePending = ref(false);
  const rangeError = ref<"failed" | "timeout" | "busy">();
  let rangeTimer: ReturnType<typeof setTimeout> | undefined;
  let rangeSequence = 0;
  const rangeInterrupted = ref(false);
  let previousRange: { preview: Calculation["result"]; result: Range["result"] } | undefined;
  let activeRange: { cancel: () => void } | undefined;

  function cancelRange(clear = true) {
    clearTimeout(rangeTimer);
    rangeTimer = undefined;
    const active = activeRange;
    activeRange = undefined;
    rangePending.value = false;
    active?.cancel();
    if (clear) {
      previousRange = undefined;
      rangeInterrupted.value = false;
      currentRange.value = undefined;
      rangeError.value = undefined;
    }
  }

  const calculationKey = computed(() => {
    if (!calculationRequest.value) return undefined;
    return JSON.stringify([calculationRequest.value, hass.value?.user?.id]);
  });
  const requestedKey = ref<string>();
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let writeGeneration = 0;
  function beginWrite() {
    writeGeneration++;
    recommendation.value = undefined;
    cancelRange(false);
  }

  function rejectConfirmation(refresh: boolean) {
    invalidateCalculation();
    if (refresh) {
      // A new aging snapshot needs a fresh preview and a separate Save.
      requestedKey.value = undefined;
      schedulePreview();
    }
  }
  let disposed = false;
  let searchGeneration = 0;
  watch(
    [searchContext, blocked],
    () => {
      searchGeneration++;
      recommendation.value = undefined;
      searchError.value = undefined;
    },
    { flush: "sync" },
  );
  watch(
    [calculationKey, () => hass.value?.connection, () => base.value],
    () => {
      generation++;
      cancelRange();
      requestedKey.value = undefined;
      calculation.value = undefined;
      recommendation.value = undefined;
      searchError.value = undefined;
      calculationError.value = undefined;
      calculationStale.value = false;
      schedulePreview();
    },
    { flush: "sync" },
  );
  watch(blocked, (value) => {
    if (value) cancelRange(false);
    schedulePreview();
  });
  onScopeDispose(() => {
    disposed = true;
    cancelRange();
    generation++;
    clearTimeout(previewTimer);
  });

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewScheduled.value = false;
    if (
      disposed ||
      blocked.value ||
      !calculationKey.value ||
      requestedKey.value === calculationKey.value ||
      attempted.value
    )
      return;
    previewScheduled.value = true;
    previewTimer = setTimeout(() => {
      previewScheduled.value = false;
      void calculate(false);
    }, 180);
  }

  function invalidateCalculation() {
    cancelRange();
    calculation.value = undefined;
    recommendation.value = undefined;
    searchError.value = undefined;
    calculationError.value = undefined;
    calculationStale.value = true;
  }

  // The server replaces its single confirmation ticket even for an unchanged search.
  function refreshPreviewAfterSearch() {
    if (calculation.value && currentRange.value)
      previousRange = { preview: calculation.value, result: currentRange.value };
    calculation.value = undefined;
    currentRange.value = undefined;
    requestedKey.value = undefined;
  }

  async function calculate(search: boolean) {
    const client = hass.value;
    const request = calculationRequest.value;
    const key = calculationKey.value;
    if (!client || !request || !key || calculationPending.value || attempted.value || blocked.value)
      return;
    if (search ? !canSearch.value : requestedKey.value === key) return;
    const interruptedRange = search && (rangePending.value || rangeTimer !== undefined);
    if (search) cancelRange(false);
    else requestedKey.value = key;
    const searchAtRequest = searchGeneration;
    const editorGeneration = generation;
    const writeAtRequest = writeGeneration;
    const epoch = session.connectionEpoch;
    const current = () =>
      !disposed &&
      !session.disposed &&
      epoch === session.connectionEpoch &&
      editorGeneration === generation &&
      key === calculationKey.value &&
      (!search || (!blocked.value && canSearch.value && searchAtRequest === searchGeneration));
    if (search) recommendation.value = undefined;
    calculationPending.value = search ? "search" : "preview";
    try {
      const response = await readPassportDeadline(
        callBreweryWS(client, {
          type: search
            ? "brewery/batches/search_hop_calculation"
            : "brewery/batches/preview_hop_calculation",
          ...request,
        }),
      );
      if (
        search &&
        response &&
        editorGeneration === generation &&
        epoch === session.connectionEpoch &&
        writeAtRequest === writeGeneration
      )
        refreshPreviewAfterSearch();
      if (
        !current() ||
        writeAtRequest !== writeGeneration ||
        !response ||
        response.batch_id !== request.batch_id ||
        response.batch_revision !== request.expected_revision ||
        response.recipe_revision !== request.expected_recipe_revision
      )
        return;
      calculationStale.value = false;
      if (search) {
        searchError.value = undefined;
        const proposal = response.recommendation;
        if (!proposal || proposal.status === "unavailable" || proposal.status === "unchanged") {
          recommendation.value = proposal ?? { status: "unavailable" };
        } else if (proposal.grams && applyGrams(proposal.grams)) {
          recommendation.value = proposal;
        } else {
          searchError.value = "failed";
        }
      } else {
        calculationError.value = undefined;
        calculation.value = response;
        const previous = previousRange;
        previousRange = undefined;
        if (
          previous &&
          previous.preview.model === response.model &&
          samePassportValue(previous.preview.draft, response.draft) &&
          samePassportValue(previous.preview.current, response.current)
        ) {
          currentRange.value = { current: previous.result.current };
        } else if (response.confirmation_id) scheduleRange();
      }
    } catch (error) {
      if (!current() || writeAtRequest !== writeGeneration) return;
      const code = wsErrorCode(error);
      if (code === "planning_conflict") {
        requireReadback();
      } else {
        if (code === "hop_calculation_stale" || code === "hop_confirmation_stale") {
          invalidateCalculation();
        } else {
          const timeout =
            code === "hop_calculation_timeout" || error instanceof PassportReadTimeout;
          const failure = timeout ? "timeout" : "failed";
          if (search) {
            // A lost response leaves the server ticket unknown.
            if (error instanceof PassportReadTimeout) refreshPreviewAfterSearch();
            searchError.value = failure;
            rangeInterrupted.value = interruptedRange;
          } else calculationError.value = failure;
        }
      }
    } finally {
      calculationPending.value = undefined;
      schedulePreview();
    }
  }

  function scheduleRange() {
    clearTimeout(rangeTimer);
    rangeTimer = undefined;
    const preview = calculation.value;
    const write = writeGeneration;
    rangeTimer = setTimeout(() => {
      if (write === writeGeneration && calculation.value === preview) void calculateRange();
    }, 300);
  }

  const canCalculateRange = computed(
    () =>
      !blocked.value &&
      !attempted.value &&
      !calculationPending.value &&
      !rangePending.value &&
      Boolean(calculation.value?.confirmation_id) &&
      (!currentRange.value || currentRange.value.current.reason === "budget"),
  );

  async function calculateRange() {
    const client = hass.value;
    const token = calculation.value?.confirmation_id;
    if (!client || !token || !canCalculateRange.value) return;
    clearTimeout(rangeTimer);
    rangeTimer = undefined;
    const request = { preview_id: token, request_id: String(++rangeSequence) };
    const epoch = session.connectionEpoch;
    const operation = {
      cancel: () => {
        if (epoch === session.connectionEpoch) {
          void callBreweryWS(client, {
            type: "brewery/batches/cancel_hop_range",
            ...request,
          }).catch(() => undefined);
        }
      },
    };
    activeRange = operation;
    if (currentRange.value?.range_id) currentRange.value = { current: currentRange.value.current };
    rangeInterrupted.value = false;
    rangePending.value = true;
    rangeError.value = undefined;
    try {
      const result = await readPassportDeadline(
        callBreweryWS(client, { type: "brewery/batches/calculate_current_hop_range", ...request }),
      );
      if (activeRange === operation && epoch === session.connectionEpoch)
        currentRange.value = result;
    } catch (error) {
      if (activeRange !== operation || epoch !== session.connectionEpoch) return;
      const code = wsErrorCode(error);
      if (code === "planning_conflict") requireReadback();
      if (code === "hop_confirmation_stale") {
        invalidateCalculation();
        return;
      }
      rangeError.value =
        code === "hop_calculation_busy"
          ? "busy"
          : code === "hop_calculation_timeout" || error instanceof PassportReadTimeout
            ? "timeout"
            : "failed";
      operation.cancel();
    } finally {
      if (activeRange === operation) {
        activeRange = undefined;
        rangePending.value = false;
      }
    }
  }

  // The slot can still contain an older request after the draft changes.
  const saveWaitingForPreview = computed(
    () =>
      (Boolean(calculationRequest.value?.additions.some((dose) => dose.package_id)) &&
        (requestedKey.value !== calculationKey.value || calculationPending.value === "preview")) ||
      (calculationPending.value === "search" && Boolean(calculation.value?.confirmation_id)),
  );

  return {
    calculation,
    calculationError,
    searchError,
    calculationStale,
    recommendation,
    previewScheduled,
    calculationPending,
    calculate,
    currentRange,
    rangePending,
    rangeInterrupted,
    rangeError,
    calculateRange,
    canCalculateRange,
    saveWaitingForPreview,
    beginWrite,
    rejectConfirmation,
  };
}
