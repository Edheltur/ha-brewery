import { computed, ref, shallowRef, type Ref } from "vue";
import type { CatalogFailure } from "../../../../shared/components/recipe-screen-ui";
import type BreweryForm from "../../../../shared/forms/brewery-form.vue";
import type { FormValues } from "../../../../shared/forms/models.jsonschema";
import {
  breweryWsError,
  callBreweryWS,
  type HomeAssistant,
} from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { PlanningDraft, ScaleIntent } from "../../session/planning-draft";
import type { useBatchSession } from "../../session/use-batch-session";

type Scaling = Commands["brewery/batches/preview_scaling"]["result"];
type WaterField = "mash_water_volume" | "sparge_water_volume";

export function useScalingPreview({
  session,
  hass,
  getRecipeId,
  restored,
  formView,
  scaledDraft,
  hasScaleField,
  incompatibleVolumes,
  positiveOriginal,
  saveDraft,
  invalidateMineralization,
}: {
  session: ReturnType<typeof useBatchSession>;
  hass: Readonly<Ref<HomeAssistant | undefined>>;
  getRecipeId: () => string;
  restored?: PlanningDraft;
  formView: Readonly<Ref<InstanceType<typeof BreweryForm> | undefined>>;
  scaledDraft: Ref<FormValues>;
  hasScaleField: Readonly<Ref<boolean>>;
  incompatibleVolumes: () => boolean;
  positiveOriginal: (field: WaterField) => boolean;
  saveDraft: (update: Partial<PlanningDraft>, source?: "derived") => void;
  invalidateMineralization: () => void;
}) {
  const { batch } = session;
  let scaleRequest = 0;
  let interruptedScale: ScaleIntent | undefined;
  let applyingScalePreview = false;
  const anchor = ref<WaterField>("mash_water_volume");
  const scaling = shallowRef<Scaling>();
  const scaleError = shallowRef<CatalogFailure>();
  const failedScale = ref<ScaleIntent | "invalid">();
  const activeScale = ref<ScaleIntent>();
  const scaleWaiting = computed(() => activeScale.value !== undefined);
  const scaleRequired = ref(
    Boolean(
      restored?.scalePreview || restored?.restoreVolumes || restored?.form?.edits?.scale_recipe,
    ),
  );
  async function previewScale(restore = false) {
    const invalidVolumes = failedScale.value === "invalid" && incompatibleVolumes();
    interruptedScale = undefined;
    const request = ++scaleRequest;
    invalidateMineralization();
    scaling.value = undefined;
    scaleError.value = undefined;
    activeScale.value = undefined;
    scaleRequired.value = true;
    failedScale.value = undefined;
    const intent = restore ? "restore" : "preview";
    const markFailed = (phase: "failed" | "invalid") => {
      failedScale.value = phase === "invalid" ? phase : intent;
      saveDraft({ restoreVolumes: undefined, scalePreview: { intent, phase } }, "derived");
    };
    const client = hass.value;
    const view = formView.value;
    const values = scaledDraft.value;
    const recipeId = getRecipeId();
    const enabled = hasScaleField.value && values.scale_recipe === true;
    const volume = values[anchor.value];
    const reserve = values.sparge_water_reserve_volume;
    if (!client || !view) return;
    if (
      typeof reserve !== "number" ||
      (enabled &&
        !restore &&
        (invalidVolumes || typeof volume !== "number" || !positiveOriginal(anchor.value)))
    ) {
      markFailed("invalid");
      scaleError.value = {};
      return;
    }

    const current = batch.value;
    const brew = current?.batch.brew;
    activeScale.value = intent;
    saveDraft({ restoreVolumes: undefined, scalePreview: { intent, phase: "pending" } }, "derived");
    try {
      const result = await callBreweryWS(client, {
        type: "brewery/batches/preview_scaling",
        recipe_id: brew && "recipe_id" in brew ? brew.recipe_id : recipeId,
        ...(current ? { batch_id: current.batch.id, expected_revision: current.revision } : {}),
        expected_recipe_revision: current?.recipe_revision,
        enabled,
        anchor: restore
          ? "restore"
          : enabled
            ? anchor.value === "mash_water_volume"
              ? "mash"
              : "sparge"
            : "manual",
        ...(typeof volume === "number" ? { volume } : {}),
        ...(typeof values.mash_water_volume === "number" ? { mash: values.mash_water_volume } : {}),
        ...(typeof values.sparge_water_volume === "number"
          ? { sparge: values.sparge_water_volume }
          : {}),
        reserve,
      });
      if (
        session.disposed ||
        request !== scaleRequest ||
        view !== formView.value ||
        recipeId !== getRecipeId()
      )
        return;
      if (result.volumes) {
        const patch: Record<string, number | undefined> = {};
        if (restore || anchor.value === "sparge_water_volume")
          patch.mash_water_volume = result.volumes.mash ?? undefined;
        if (restore || anchor.value === "mash_water_volume")
          patch.sparge_water_volume = result.volumes.sparge ?? undefined;
        applyingScalePreview = true;
        try {
          view.setNumbers(patch);
        } finally {
          applyingScalePreview = false;
        }
        const next = { ...scaledDraft.value };
        for (const [field, value] of Object.entries(patch)) {
          if (value === undefined) delete next[field];
          else next[field] = value;
        }
        scaledDraft.value = next;
      }
      scaling.value = result;
      saveDraft({ scalePreview: { intent: "preview", phase: "ready" } }, "derived");
    } catch (error) {
      if (session.disposed || request !== scaleRequest || view !== formView.value) return;
      activeScale.value = undefined;
      markFailed("failed");
      const localized = await breweryWsError(client, error);
      if (!session.disposed && request === scaleRequest && view === formView.value)
        scaleError.value = localized;
    } finally {
      if (!session.disposed && request === scaleRequest) activeScale.value = undefined;
    }
  }

  return {
    scaling,
    scaleError,
    failedScale,
    activeScale,
    scaleWaiting,
    scaleRequired,
    anchor,
    previewScale,
    get interrupted() {
      return interruptedScale;
    },
    get applying() {
      return applyingScalePreview;
    },
    interrupt() {
      if (!activeScale.value) return;
      interruptedScale = activeScale.value;
      scaleRequest++;
      activeScale.value = undefined;
    },
    invalidate() {
      scaleRequest++;
      interruptedScale = undefined;
    },
    invalidateRequest() {
      scaleRequest++;
    },
  };
}
