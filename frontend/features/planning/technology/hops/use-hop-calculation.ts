import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { readPassportDeadline } from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { callBreweryWS, wsErrorCode } from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";
import type { HopWriteRef } from "./hop-write-receipt";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"];
type Request = Omit<Calculation["request"], "type">;

export function useHopCalculation(
  session: ReturnType<typeof useBatchSession>,
  base: Ref<Batch | undefined>,
  calculationRequest: Ref<Request | undefined>,
  blocked: Ref<boolean>,
  attempted: HopWriteRef,
  requireReadback: () => void,
) {
  const { hass } = useRecipeScreenUi();
  const calculation = shallowRef<Calculation["result"]>();
  const calculationError = ref<"failed" | "timeout">();
  const calculationStale = ref(false);
  const searchResult = ref(false);
  const recommendation = shallowRef<Calculation["result"]["recommendation"]>();
  const previewScheduled = ref(false);
  const calculationPending = ref<"preview" | "search" | "range">();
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
  watch(
    [calculationKey, () => hass.value?.connection, () => base.value],
    () => {
      generation++;
      requestedKey.value = undefined;
      calculation.value = undefined;
      searchResult.value = false;
      recommendation.value = undefined;
      calculationError.value = undefined;
      calculationStale.value = false;
      schedulePreview();
    },
    { flush: "sync" },
  );
  watch(blocked, schedulePreview);
  onScopeDispose(() => {
    disposed = true;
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
    calculation.value = undefined;
    searchResult.value = false;
    recommendation.value = undefined;
    calculationError.value = undefined;
    calculationStale.value = true;
  }

  async function calculate(search: boolean, range = false) {
    const client = hass.value;
    const request = calculationRequest.value;
    const key = calculationKey.value;
    if (!client || !request || !key || calculationPending.value || attempted.value || blocked.value)
      return;
    if (!search && !range && requestedKey.value === key) return;
    requestedKey.value = key;
    const editorGeneration = generation;
    const writeAtRequest = writeGeneration;
    const epoch = session.connectionEpoch;
    const current = () =>
      !disposed &&
      !session.disposed &&
      epoch === session.connectionEpoch &&
      editorGeneration === generation &&
      key === calculationKey.value;
    if (search) recommendation.value = undefined;
    calculationPending.value = range ? "range" : search ? "search" : "preview";
    const previous = calculation.value;
    try {
      const response = await readPassportDeadline(
        range
          ? callBreweryWS(client, {
              type: "brewery/batches/range_hop_calculation",
              ...request,
              ...(previous?.comparison_id && { comparison_id: previous.comparison_id }),
            })
          : callBreweryWS(client, {
              type: search
                ? "brewery/batches/search_hop_calculation"
                : "brewery/batches/preview_hop_calculation",
              ...request,
            }),
      );
      if (
        !current() ||
        writeAtRequest !== writeGeneration ||
        !response ||
        response.batch_id !== request.batch_id ||
        response.batch_revision !== request.expected_revision ||
        response.recipe_revision !== request.expected_recipe_revision
      )
        return;
      calculationError.value = undefined;
      calculationStale.value = false;
      calculation.value = response;
      if (!range) {
        searchResult.value = search;
        recommendation.value = search ? response.recommendation : undefined;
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
          calculationError.value = code === "hop_calculation_timeout" ? "timeout" : "failed";
        }
      }
    } finally {
      calculationPending.value = undefined;
      schedulePreview();
    }
  }

  // The slot can still contain an older request after the draft changes.
  const saveWaitingForPreview = computed(
    () =>
      (calculationRequest.value?.additions.some((dose) => dose.package_id) &&
        (requestedKey.value !== calculationKey.value || Boolean(calculationPending.value))) ||
      Boolean(calculationPending.value && calculation.value?.confirmation_id),
  );

  return {
    calculation,
    calculationError,
    calculationStale,
    searchResult,
    recommendation,
    previewScheduled,
    calculationPending,
    calculate,
    saveWaitingForPreview,
    beginWrite,
    rejectConfirmation,
  };
}
