import type { Ref } from "vue";
import type { FormValues } from "../../../../shared/forms/models.jsonschema";
import { callBreweryWS, wsErrorCode } from "../../../../websocket/home-assistant";
import type { useBatchSession } from "../../session/use-batch-session";
import { definiteWaterRejections, type useTechnologyWrites } from "../use-technology-writes";
import type { useMineralizationPreview } from "./use-mineralization-preview";
import type { useScalingPreview } from "./use-scaling-preview";
import { waterVolumes } from "./water-volumes";

type Quote = ReturnType<typeof useMineralizationPreview>;

export function useWaterPlanning({
  session,
  scalePreview,
  formHasScale,
  calculation,
  currentQuote,
  removeLegacySalts,
  technologyFailure,
  technologyReview,
  marker,
  clearOnConfirmation,
  saving,
  resetDraft,
  finish,
}: {
  session: ReturnType<typeof useBatchSession>;
  scalePreview: ReturnType<typeof useScalingPreview>;
  formHasScale: Readonly<Ref<boolean>>;
  calculation: Quote["calculation"];
  currentQuote: Quote["currentQuote"];
  removeLegacySalts: Readonly<Ref<boolean>>;
  technologyFailure: ReturnType<typeof useTechnologyWrites>["technologyFailure"];
  technologyReview: () => boolean | undefined;
  marker: () => ((id: string, state: "pending" | "uncertain" | "confirmed") => void) | undefined;
  clearOnConfirmation: (id: string) => (() => void) | undefined;
  saving: (value: boolean) => void;
  resetDraft: () => void;
  finish: () => void;
}) {
  const { batch, reloadRequired, read, run } = session;
  const { scaling, scaleRequired } = scalePreview;

  return function saveWaterVolumes(values: FormValues) {
    void run(async (client) => {
      if (!client.user || reloadRequired.value) return;
      const epoch = session.connectionEpoch;
      const current = batch.value;
      if (!current) return;
      const scalingFields = scaling.value
        ? {
            expected_recipe_revision: scaling.value.recipe_revision,
            ...(formHasScale.value && values.scale_recipe === true
              ? { recipe_scale: scaling.value.recipe_scale }
              : {}),
          }
        : {};
      if (scaleRequired.value && !scaling.value) return;
      const reviewed = currentQuote.value;
      if (calculation.value && !reviewed) return;
      const acceptedFields = reviewed
        ? {
            mineralization: {
              calculation: reviewed.calculation,
              confirmation: reviewed.preview.confirmation,
            },
            expected_recipe_revision: reviewed.recipeRevision,
          }
        : removeLegacySalts.value
          ? { mineralization: null }
          : {};
      if (technologyFailure.value?.group === "volumes" || technologyReview()) return;
      const water = waterVolumes(values);
      if (!water) return;
      const clearConfirmed = clearOnConfirmation(current.batch.id);
      const mark = marker();
      saving(true);
      mark?.(current.batch.id, "pending");
      try {
        await callBreweryWS(client, {
          type: "brewery/batches/set_water_volumes",
          batch_id: current.batch.id,
          expected_revision: current.revision,
          ...water,
          expected_recipe_revision: current.recipe_revision,
          ...scalingFields,
          ...acceptedFields,
        });
        clearConfirmed?.();
        mark?.(current.batch.id, "confirmed");
        if (!session.disposed) resetDraft();
      } catch (error) {
        const code = wsErrorCode(error);
        const uncertain =
          epoch !== session.connectionEpoch ||
          typeof code !== "string" ||
          !definiteWaterRejections.has(code);
        mark?.(current.batch.id, uncertain ? "uncertain" : "confirmed");
        if (!uncertain && code === "batch_started") {
          reloadRequired.value = true;
          session.refreshWhenIdle();
          return;
        }
        if (uncertain) {
          if (!session.disposed) {
            technologyFailure.value = { group: "volumes", uncertain: true };
            reloadRequired.value = true;
          }
          return;
        }
        throw error;
      } finally {
        saving(false);
      }

      finish();
      if (!session.disposed && epoch === session.connectionEpoch) await read(client);
    });
  };
}
