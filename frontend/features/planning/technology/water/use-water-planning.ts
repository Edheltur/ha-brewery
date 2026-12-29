import type { Ref } from "vue";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { FormValues } from "../../../../shared/forms/models.jsonschema";
import { callBreweryWS, wsErrorCode } from "../../../../websocket/home-assistant";
import type { useBatchSession } from "../../session/use-batch-session";
import { definiteWaterRejections, type useTechnologyWrites } from "../use-technology-writes";
import type { useMineralizationPreview } from "./use-mineralization-preview";
import type { useScalingPreview } from "./use-scaling-preview";
import { waterVolumes } from "./water-volumes";

type Quote = ReturnType<typeof useMineralizationPreview>;
type WaterPlan = Commands["brewery/batches/get"]["result"]["batch"]["water_plan"];

export function canonicalWaterValue(value: unknown) {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

function mineralizationSnapshot(plan: WaterPlan) {
  return canonicalWaterValue({
    salt_additions: plan?.salt_additions,
    salt_additions_basis: plan?.salt_additions_basis,
    calculated_profiles_mg_l: plan?.calculated_profiles_mg_l,
  });
}

export function useWaterPlanning({
  session,
  scalePreview,
  formHasScale,
  calculation,
  currentQuote,
  removeLegacySalts,
  technologyFailure,
  reconcileTechnology,
  technologyReview,
  currentUser,
  marker,
  clearOnConfirmation,
  saving,
  resetDraft,
  draftGeneration,
  finish,
}: {
  session: ReturnType<typeof useBatchSession>;
  scalePreview: ReturnType<typeof useScalingPreview>;
  formHasScale: Readonly<Ref<boolean>>;
  calculation: Quote["calculation"];
  currentQuote: Quote["currentQuote"];
  removeLegacySalts: Readonly<Ref<boolean>>;
  technologyFailure: ReturnType<typeof useTechnologyWrites>["technologyFailure"];
  reconcileTechnology: ReturnType<typeof useTechnologyWrites>["reconcileTechnology"];
  technologyReview: () => boolean | undefined;
  currentUser: () => string | null | undefined;
  marker: () => ((id: string, state: "pending" | "uncertain" | "confirmed") => void) | undefined;
  clearOnConfirmation: (id: string) => (() => void) | undefined;
  saving: (value: boolean) => void;
  resetDraft: () => void;
  draftGeneration: () => number | undefined;
  finish: () => void;
}) {
  const { batch, reloadRequired, read, run } = session;
  const { scaling, scaleRequired } = scalePreview;

  return function saveWaterVolumes(values: FormValues) {
    void run(async (client) => {
      if (!client.user || reloadRequired.value) return;
      const epoch = session.connectionEpoch;
      const user = client.user.id ?? null;
      const current = batch.value;
      if (!current) return;
      let scalingFields = scaling.value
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
      const expectedRecipeRevision =
        reviewed?.recipeRevision ?? scaling.value?.recipe_revision ?? current.recipe_revision;
      const water = waterVolumes(values);
      if (!water) return;
      const residual =
        typeof values.expected_kettle_residual_volume === "number"
          ? values.expected_kettle_residual_volume
          : null;
      const previousResidual =
        current.batch.clarifications?.expected_kettle_residual_volume?.volume.value ?? null;
      const residualChanged = residual !== previousResidual;
      const reconcileWrite = residualChanged || current.water_scaling_mode === "total";
      const previousWater = current.batch.water_plan;
      const sameWater = Object.entries(water).every(
        ([name, value]) => current.edit_form?.data[name] === value,
      );
      const retainStaleScale =
        current.scaling_outdated &&
        !scaleRequired.value &&
        !scaling.value &&
        values.scale_recipe === true;
      if (retainStaleScale) {
        if (!residualChanged || !sameWater || reviewed || removeLegacySalts.value) return;
        scalingFields = { recipe_scale: current.batch.recipe_scale };
      }
      const keepsWaterPlan =
        sameWater &&
        Object.entries(water).every(
          ([name, value]) =>
            canonicalWaterValue(previousWater?.[name as keyof typeof water]) ===
            canonicalWaterValue({
              volume: { value, unit: "l" },
              temperature: { value: 20, unit: "C" },
            }),
        );
      const expectedMineralization = reviewed
        ? reviewed.preview.expected_water_plan &&
          mineralizationSnapshot(reviewed.preview.expected_water_plan)
        : mineralizationSnapshot(
            !removeLegacySalts.value && keepsWaterPlan ? previousWater : undefined,
          );

      const submittedGeneration = draftGeneration();
      const clearConfirmed = clearOnConfirmation(current.batch.id);
      const mark = marker();
      const confirm = () => {
        clearConfirmed?.();
        mark?.(current.batch.id, "confirmed");
        resetDraft();
      };
      saving(true);
      mark?.(current.batch.id, "pending");
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const write = callBreweryWS(client, {
          type: "brewery/batches/set_water_volumes",
          batch_id: current.batch.id,
          expected_revision: current.revision,
          ...water,
          ...(residualChanged ? { expected_kettle_residual_volume: residual } : {}),
          expected_recipe_revision: expectedRecipeRevision,
          ...scalingFields,
          ...acceptedFields,
        });
        if (reconcileWrite) {
          await Promise.race([
            write,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error("Water save response timed out")),
                15_000,
              );
            }),
          ]);
        } else await write;
        if (session.disposed) {
          if (reconcileWrite) return;
          clearConfirmed?.();
          mark?.(current.batch.id, "confirmed");
          return;
        }
        if (reconcileWrite && (epoch !== session.connectionEpoch || user !== currentUser()))
          throw new Error("Water save connection changed");
        confirm();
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
            if (reconcileWrite) {
              reconcileTechnology.value = () => {
                if (session.disposed || user !== currentUser()) return;
                const latest = batch.value;
                if (!latest || latest.batch.id !== current.batch.id || reloadRequired.value) return;
                reconcileTechnology.value = undefined;
                const latestResidual =
                  latest.batch.clarifications?.expected_kettle_residual_volume?.volume.value ??
                  null;
                const expectedScale =
                  "recipe_scale" in scalingFields ? scalingFields.recipe_scale : undefined;
                const sameScale =
                  current.water_scaling_mode === "total"
                    ? latest.batch.recipe_scale === expectedScale
                    : (latest.batch.recipe_scale ?? 1) === (expectedScale ?? 1);
                const confirmed =
                  latest.revision === current.revision + 1 &&
                  latest.recipe_revision === expectedRecipeRevision &&
                  latestResidual === residual &&
                  sameScale &&
                  Object.entries(water).every(
                    ([name, value]) => latest.edit_form?.data[name] === value,
                  ) &&
                  expectedMineralization !== undefined &&
                  mineralizationSnapshot(latest.batch.water_plan) === expectedMineralization;
                // Readback can prove the write after the user edits or closes its form.
                if (
                  confirmed &&
                  submittedGeneration !== undefined &&
                  submittedGeneration === draftGeneration()
                ) {
                  confirm();
                  finish();
                } else mark?.(current.batch.id, "confirmed");
                technologyFailure.value = undefined;
              };
              session.refreshWhenIdle();
            }
          }
          return;
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        saving(false);
      }

      finish();
      if (!session.disposed && epoch === session.connectionEpoch) await read(client);
    });
  };
}
