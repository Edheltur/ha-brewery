import { computed, ref, shallowRef, useId, watch, type Ref } from "vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import type BreweryForm from "../../../../shared/forms/brewery-form.vue";
import { collectValues } from "../../../../shared/forms/form-values";
import type { FormDefinition, FormValues } from "../../../../shared/forms/models.jsonschema";
import {
  createRegionalNumberFormatter,
  massInGrams,
  volumeInLiters,
  type createQuantityFormatter,
} from "../../../../shared/formatting/quantity-format";
import { useHaComponents } from "../../../../shared/ha/ha-components";
import type { Commands } from "../../../../websocket/models.jsonschema";
import {
  mineralizationDraft,
  normalizeMineralizationDraft,
  sameSaltSelection,
} from "../../../water/mineralization-draft";
import { targetsMgL, type Targets } from "../../../water/water-profile-selection";
import type { PlanningDraft } from "../../session/planning-draft";
import type { useBatchSession } from "../../session/use-batch-session";
import { useMineralizationPreview } from "./use-mineralization-preview";
import { processPresentation } from "../process-presentation";
import { useScalingPreview } from "./use-scaling-preview";
import { canonicalWaterValue } from "./use-water-planning";
import { volumes, waterVolumes } from "./water-volumes";

type WaterField = "mash_water_volume" | "sparge_water_volume";
type Batch = Commands["brewery/batches/get"]["result"];

export function useWaterVolumeEditor({
  session,
  id,
  getRecipeId,
  entry,
  restored,
  readDraft,
  savedRecipe,
  formatter,
  saveDraft,
  animateSection,
  blocked,
  uncertainCreation,
  outsideWaterForm,
  leaveAfterMissing,
}: {
  session: ReturnType<typeof useBatchSession>;
  id?: string;
  getRecipeId: () => string;
  entry: Readonly<Ref<"date" | "volumes" | "start" | undefined>>;
  restored: Ref<PlanningDraft | undefined>;
  readDraft: () => PlanningDraft | undefined;
  savedRecipe: Readonly<Ref<Batch["effective_recipe"]>>;
  formatter: Readonly<Ref<ReturnType<typeof createQuantityFormatter>>>;
  saveDraft: (update: Partial<PlanningDraft>, source?: "derived") => void;
  animateSection: (section: "volumes" | "mineralization" | "quote") => void;
  blocked: () => boolean;
  uncertainCreation: () => boolean;
  outsideWaterForm: (name: string) => boolean;
  leaveAfterMissing: () => void;
}) {
  const { hass, i18n, onlineContext } = useRecipeScreenUi();
  const { batch, refreshing, reloadRequired } = session;
  const waterEditLabel = computed(() =>
    i18n.value.t(
      displayVolumes.value?.sparge_water_reserve_volume || displayVolumes.value?.salt_additions
        ? "ui.planning.edit_volumes"
        : "ui.planning.add_water_preparation",
    ),
  );
  const restoreIcon =
    "M13 3a9 9 0 0 0-9 9H1l4 4 4-4H6a7 7 0 1 1 7 7 7 7 0 0 1-4.9-2L6.7 18.4A9 9 0 1 0 13 3m-1 5v5l4.3 2.5.7-1.2-3.5-2.1V8z";

  const closeIcon =
    "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z";
  const selectedRemovalContext = ref<string>();
  const targets = computed<Targets>(() => {
    const planned = batch.value?.water_targets;
    return planned ?? targetsMgL(savedRecipe.value?.target_ions);
  });
  const hasPotassiumTarget = computed(() => targets.value.potassium !== undefined);
  const hasTargets = computed(() => Object.keys(targets.value).length > 0);
  const status = computed(() => batch.value?.water_plan_status);
  const waterBlock = computed(() => {
    const state = status.value;
    return state === "volumes_required" ||
      state === "required" ||
      (state === "outdated" && hasTargets.value)
      ? state
      : undefined;
  });
  const usesTotalWater = computed(() => !processPresentation(batch.value).grain);
  const vesselLabels = computed(() =>
    usesTotalWater.value
      ? {
          mash: i18n.value.t("batch.fields.main_water_vessel") ?? "",
          sparge: i18n.value.t("batch.fields.dilution_water_vessel") ?? "",
        }
      : undefined,
  );
  const waterVolumeLabels = computed(() =>
    usesTotalWater.value
      ? ([
          "batch.fields.main_water_volume",
          "batch.fields.dilution_water_volume",
          "batch.fields.reserve_water_volume",
        ] as const)
      : ([
          "ui.planning.water_mash_label",
          "ui.planning.water_sparge_label",
          "ui.planning.water_reserve_label",
        ] as const),
  );
  const form = computed<FormDefinition | undefined>(() => {
    const base = batch.value?.edit_form;
    if (!base || entry.value !== "volumes") return undefined;
    return {
      schema: base.schema.filter(({ name }) => !outsideWaterForm(name)),
      rows: [[...volumes]],
      data: base.data,
    };
  });

  const hasScaleField = computed(
    () => form.value?.schema.some(({ name }) => name === "scale_recipe") === true,
  );
  const unavailableScale = computed(() => !!form.value && !hasScaleField.value);
  const scaleReasonId = useId();
  const scaleUnavailableReason = computed(() => {
    if (!unavailableScale.value || reloadRequired.value || refreshing.value) return undefined;
    const basis = batch.value?.original_water_volumes;
    if (usesTotalWater.value) {
      if (basis?.mash === null) return "ui.planning.scale_basis_unknown";
      if (basis?.mash === 0) return "ui.planning.scale_total_zero";
    }
    if (basis?.mash === null && basis.sparge === null) return "ui.planning.scale_basis_unknown";
    if (basis?.mash === null) return "ui.planning.scale_mash_unknown";
    if (basis?.sparge === null) return "ui.planning.scale_sparge_unknown";
    if (basis?.mash === 0 && basis.sparge === 0) return "ui.planning.scale_basis_zero";
    return "ui.planning.scale_unavailable";
  });
  const scaleUnavailableView = shallowRef<HTMLElement>();
  const { stateOf: scaleControlState } = useHaComponents(
    () => (unavailableScale.value ? ["selector", "boolean"] : []),
    () => hass.value,
    () => scaleUnavailableView.value ?? null,
  );
  const waterEditTrigger = shallowRef<HTMLElement>();

  const formView = shallowRef<InstanceType<typeof BreweryForm>>();
  const waterNumber = computed(
    () =>
      createRegionalNumberFormatter(
        hass.value?.language ?? "en",
        hass.value?.locale?.number_format,
        {
          maximumFractionDigits: 2,
          useGrouping: false,
          numberingSystem: "latn",
        },
      ).format,
  );
  const planningVolumes = computed(() => entry.value === "volumes");
  const scaledDraft = shallowRef<FormValues>({});
  const mineralizationApplicable = computed(() => !usesTotalWater.value || draftTotal.value !== 0);
  const waterTouched = ref(false);
  const waterDirty = computed(() => {
    const view = formView.value;
    if (!form.value || !view) return false;
    const confirmed = collectValues(form.value.schema, form.value.data).values;
    const editableVolumes = [...volumes, "expected_kettle_residual_volume"];
    const changedVolume = editableVolumes.some(
      (name) => scaledDraft.value[name] !== confirmed[name],
    );
    const values = view.values();
    const invalidVolume = editableVolumes.some(
      (name) => values[name] === undefined && view.hasNumberText(name),
    );
    const changedScale =
      hasScaleField.value &&
      ((scaledDraft.value.scale_recipe === true) !== (confirmed.scale_recipe === true) ||
        (scaledDraft.value.scale_recipe === true &&
          scaling.value !== undefined &&
          (scaling.value.recipe_scale ?? 1) !== (batch.value?.batch.recipe_scale ?? 1)));
    const editor = mineralization.value;
    return (
      invalidVolume ||
      ((waterTouched.value || scaling.value !== undefined) && (changedVolume || changedScale)) ||
      changedWaterPlan.value ||
      removeLegacySalts.value ||
      (!!editor && !sameSaltSelection(editor.forms, initialMineralization.value?.forms ?? []))
    );
  });
  const legacySalts = computed(
    () => !hasTargets.value && Object.keys(displayVolumes.value?.salt_additions ?? {}).length > 0,
  );
  const legacySaltContext = computed(() => {
    const planned = batch.value?.batch.brew;
    return legacySalts.value && planned && "recipe_id" in planned
      ? JSON.stringify([planned.recipe_id, displayVolumes.value?.salt_additions])
      : undefined;
  });

  const removeLegacySalts = computed(
    () =>
      selectedRemovalContext.value !== undefined &&
      selectedRemovalContext.value === legacySaltContext.value,
  );

  function chooseLegacySaltRemoval(remove: boolean) {
    selectedRemovalContext.value = remove ? legacySaltContext.value : undefined;
    saveDraft({ removeSaltsContext: selectedRemovalContext.value });
  }

  function restoreLegacySaltRemoval() {
    const saved = readDraft()?.removeSaltsContext;
    if (saved !== undefined && saved !== legacySaltContext.value) chooseLegacySaltRemoval(false);
    else selectedRemovalContext.value = saved;
  }

  const scalePreview = useScalingPreview({
    session,
    hass,
    getRecipeId: getRecipeId,
    restored: restored.value,
    formView,
    scaledDraft,
    hasScaleField,
    incompatibleVolumes: () => incompatibleVolumes.value,
    positiveOriginal,
    saveDraft,
    invalidateMineralization: () => invalidateMineralization(),
  });
  const {
    scaling,
    scaleError,
    failedScale,
    activeScale,
    scaleWaiting,
    scaleRequired,
    anchor,
    previewScale,
  } = scalePreview;
  const {
    quote,
    mineralization,
    initialMineralization,
    mineralizationFailure,
    mineralizationStale,
    mineralizationPending,
    invalidateMineralization,
    setMineralization,
    toggleMineralization,
    currentQuote,
    calculation,
    replacesSalts,
    canPreviewMineralization,
    previewMineralization,
    watchMineralization,
    resetMineralizationPresentation,
    mineralizationHeading,
    mineralizationTrigger,
  } = useMineralizationPreview({
    session,
    id,
    recipeId: getRecipeId(),
    hass,
    onlineContext,
    hasTargets,
    hasPotassiumTarget,
    applicable: mineralizationApplicable,
    scaledDraft,
    planningVolumes,
    blocked: () => blocked(),
    uncertainCreation: () => uncertainCreation(),
    scaleReady: () => !scaleRequired.value || Boolean(scaling.value),
    animateSection,
    saveDraft,
    leaveAfterMissing: () => leaveAfterMissing(),
  });

  const originalVolumes = computed(() => {
    const basis = batch.value?.original_water_volumes;
    return { mash_water_volume: basis?.mash, sparge_water_volume: basis?.sparge };
  });

  const incompatibleVolumes = computed(
    () =>
      !usesTotalWater.value &&
      scaledDraft.value.scale_recipe === true &&
      (["mash_water_volume", "sparge_water_volume"] as const).some((field) => {
        const volume = scaledDraft.value[field];
        return originalVolumes.value[field] === 0 && typeof volume === "number" && volume !== 0;
      }),
  );

  function positiveOriginal(field: WaterField) {
    const volume = originalVolumes.value[usesTotalWater.value ? "mash_water_volume" : field];
    return typeof volume === "number" && volume > 0;
  }

  function defaultAnchor(): WaterField {
    return positiveOriginal("mash_water_volume") ? "mash_water_volume" : "sparge_water_volume";
  }

  watch(
    [formView, getRecipeId],
    () => {
      scalePreview.invalidate();
      invalidateMineralization();
      resetMineralizationPresentation();
      scaling.value = undefined;
      activeScale.value = undefined;
      scaleError.value = undefined;
      failedScale.value = undefined;
      scaledDraft.value = formView.value?.values() ?? {};
      mineralizationFailure.value = undefined;
      mineralizationStale.value = false;
      const previous = restored.value?.form;
      waterTouched.value = Boolean(
        (previous && Object.keys(previous.edits ?? {}).length) ||
        restored.value?.restoreVolumes ||
        restored.value?.scalePreview,
      );
      initialMineralization.value = mineralizationDraft(hasPotassiumTarget.value);
      if (formView.value && planningVolumes.value) restoreLegacySaltRemoval();
      else selectedRemovalContext.value = undefined;
      const editResidualIndependently =
        batch.value?.scaling_outdated &&
        form.value?.schema.some(({ name }) => name === "expected_kettle_residual_volume");
      const savedMineralization = restored.value?.mineralization;
      mineralization.value =
        formView.value && planningVolumes.value && hasTargets.value && savedMineralization !== null
          ? savedMineralization
            ? normalizeMineralizationDraft(savedMineralization, hasPotassiumTarget.value)
            : editResidualIndependently
              ? undefined
              : mineralizationDraft(hasPotassiumTarget.value, previous)
          : undefined;
      const savedPreview = restored.value?.scalePreview;
      scaleRequired.value = Boolean(
        savedPreview ||
        restored.value?.restoreVolumes ||
        (scaledDraft.value.scale_recipe && !editResidualIndependently),
      );
      anchor.value = restored.value?.anchor ?? defaultAnchor();
      if (formView.value) {
        if (!id || !readDraft()) saveDraft({});
        if (
          savedPreview?.phase === "invalid" ||
          (savedPreview?.phase === "failed" &&
            savedPreview.intent === "preview" &&
            incompatibleVolumes.value)
        ) {
          failedScale.value = "invalid";
          scaleError.value = {};
        } else if (savedPreview?.phase === "failed") {
          failedScale.value = savedPreview.intent;
          scaleError.value = {};
        } else if (scaleRequired.value) {
          void previewScale(savedPreview?.intent === "restore" || restored.value?.restoreVolumes);
        }
      } else restored.value = readDraft();
    },
    { flush: "post" },
  );

  function changePlanningForm(name: string, values: FormValues) {
    if (!planningVolumes.value) return;
    waterTouched.value = true;
    scaledDraft.value = values;
    if (name === "scale_recipe") anchor.value = defaultAnchor();
    else if (name === "mash_water_volume" || name === "sparge_water_volume") {
      if (values.scale_recipe && !positiveOriginal(name)) {
        if (originalVolumes.value[name] === 0 && values[name] === 0) {
          void previewScale();
          return;
        }
        scaleRequired.value = true;
        saveDraft({
          anchor: anchor.value,
          restoreVolumes: undefined,
          scalePreview: { intent: "preview", phase: "invalid" },
        });
        failedScale.value = "invalid";
        scalePreview.invalidate();
        scaling.value = undefined;
        activeScale.value = undefined;
        scaleError.value = {};
        return;
      }
      anchor.value = name;
    } else if (name !== "sparge_water_reserve_volume") return;

    saveDraft({ anchor: anchor.value, restoreVolumes: undefined });
    if (name === "scale_recipe" || values.scale_recipe || scaleRequired.value || scaling.value) {
      void previewScale();
    }
  }

  function changeVolumeText(name: string, values: FormValues) {
    if (!volumes.some((field) => field === name)) return;
    waterTouched.value = true;
    if (activeScale.value === "restore" || scalePreview.interrupted === "restore")
      changePlanningForm(name, values);
  }

  function restoreWaterVolumes() {
    waterTouched.value = true;
    void previewScale(true);
  }

  const displayVolumes = computed(() => batch.value?.batch.water_plan);
  const changedWaterPlan = computed(() => {
    const proposed = currentQuote.value?.preview.expected_water_plan;
    return (
      proposed !== undefined &&
      canonicalWaterValue(proposed) !== canonicalWaterValue(displayVolumes.value)
    );
  });
  const savedDoses = computed(() =>
    (["mash", "sparge"] as const).flatMap((vessel) =>
      Object.entries(displayVolumes.value?.salt_additions ?? {}).flatMap(([salt, amounts]) => {
        const mass = amounts[vessel];
        return mass ? [{ salt, vessel, mass }] : [];
      }),
    ),
  );

  const savedWater = computed(() =>
    waterVolumes(
      batch.value?.edit_form?.data ??
        Object.fromEntries(
          volumes.map((name) => {
            const volume = displayVolumes.value?.[name]?.volume;
            return [name, volume?.unit === "l" ? volume.value : undefined];
          }),
        ),
    ),
  );
  const draftWater = computed(() => waterVolumes(scaledDraft.value));
  const draftTotal = computed(() => totalWater(draftWater.value));
  const waterSegments = computed(() => {
    const water = savedWater.value;
    if (!water || volumes.some((field) => water[field] === undefined) || !totalWater(water))
      return undefined;
    return volumes.map((field) => water[field] ?? 0);
  });
  const savedWaterStatus = computed(() => {
    if (
      status.value === "accepted" &&
      JSON.stringify(draftWater.value) !== JSON.stringify(savedWater.value)
    )
      return "outdated";
    return status.value ?? (hasTargets.value ? "required" : "manual");
  });
  const unscaledRecipe = computed(() => {
    return scaleRequired.value ? undefined : savedRecipe.value;
  });
  const originalPreview = computed(() => scaling.value?.original ?? unscaledRecipe.value);
  const effectivePreview = computed(() => scaling.value?.effective ?? unscaledRecipe.value);
  const draftKettleVolumes = computed(() => {
    const view = formView.value;
    const values = view?.values();
    if (
      !values ||
      !waterVolumes(values) ||
      scaleWaiting.value ||
      reloadRequired.value ||
      (batch.value?.scaling_outdated && !scaling.value)
    )
      return;

    const residual = values.expected_kettle_residual_volume;
    if (residual === undefined && view?.hasNumberText("expected_kettle_residual_volume")) return;

    const target = effectivePreview.value?.beerjson.batch_size;
    const fermenters = target && volumeInLiters(target);
    if (fermenters === undefined) return;
    const kettle = fermenters + (typeof residual === "number" ? residual : 0);
    if (!Number.isFinite(kettle)) return;
    return { fermenters, kettle, residualUnknown: residual === undefined };
  });
  const draftRatio = computed(() => mashRatio(draftWater.value, effectivePreview.value));

  function totalWater(water: ReturnType<typeof waterVolumes>) {
    if (water)
      return (
        water.mash_water_volume + water.sparge_water_volume + water.sparge_water_reserve_volume
      );
  }

  function liters(volume?: number) {
    return volume === undefined
      ? "—"
      : formatter.value.quantity({ value: volume, unit: "l" }, "waterPlan");
  }

  function ratio(value?: number) {
    return value === undefined
      ? "—"
      : formatter.value.quantity({ value, unit: "l/kg" }, "brewReport");
  }

  function scaleLabel(value?: number) {
    return value === undefined ? "—" : `×${formatter.value.number(value, "1", "recipeScale")}`;
  }

  function vesselVolumes(water: ReturnType<typeof waterVolumes>) {
    if (!water) return;
    return {
      mash: liters(water.mash_water_volume),
      sparge: liters(water.sparge_water_volume + water.sparge_water_reserve_volume),
    };
  }

  function mashRatio(water: ReturnType<typeof waterVolumes>, recipe: typeof savedRecipe.value) {
    if (!water || !recipe) return;
    let mass = 0;
    for (const { type, amount } of recipe.beerjson.ingredients.fermentable_additions ?? []) {
      if (type === "grain" && amount) mass += (massInGrams(amount) ?? 0) / 1000;
    }
    if (mass > 0) return water.mash_water_volume / mass;
  }

  function watchPreviews() {
    watch(legacySaltContext, () => {
      if (formView.value && planningVolumes.value) restoreLegacySaltRemoval();
    });

    watch([hasTargets, hasPotassiumTarget], ([available, potassium], [wasAvailable]) => {
      if (!planningVolumes.value || !formView.value) return;
      if (initialMineralization.value) {
        initialMineralization.value = normalizeMineralizationDraft(
          initialMineralization.value,
          potassium,
        );
      }
      if (available !== wasAvailable) {
        setMineralization(available ? mineralizationDraft(potassium) : undefined);
      } else if (mineralization.value) {
        setMineralization(normalizeMineralizationDraft(mineralization.value, potassium));
      }
    });

    watchMineralization();
  }

  return {
    scalePreview,
    scaleUnavailableView,
    restoreIcon,
    mineralizationHeading,
    mineralizationTrigger,
    formView,
    planningVolumes,
    waterEditTrigger,
    invalidateMineralization,
    scaleRequired,
    failedScale,
    scaling,
    activeScale,
    mineralizationPending,
    waterDirty,
    waterBlock,
    status,
    hasScaleField,
    calculation,
    currentQuote,
    removeLegacySalts,
    quote,
    savedDoses,
    previewScale,
    watchPreviews,
    waterEditLabel,
    closeIcon,
    targets,
    hasTargets,
    waterVolumeLabels,
    mineralizationApplicable,
    usesTotalWater,
    vesselLabels,
    form,
    unavailableScale,
    scaleReasonId,
    scaleUnavailableReason,
    scaleControlState,
    waterNumber,
    scaleError,
    scaleWaiting,
    mineralization,
    mineralizationFailure,
    mineralizationStale,
    setMineralization,
    toggleMineralization,
    replacesSalts,
    canPreviewMineralization,
    previewMineralization,
    changePlanningForm,
    changeVolumeText,
    restoreWaterVolumes,
    displayVolumes,
    savedWater,
    draftWater,
    draftTotal,
    waterSegments,
    savedWaterStatus,
    originalPreview,
    effectivePreview,
    draftRatio,
    draftKettleVolumes,
    totalWater,
    liters,
    ratio,
    scaleLabel,
    vesselVolumes,
    mashRatio,
    legacySalts,
    chooseLegacySaltRemoval,
  };
}
