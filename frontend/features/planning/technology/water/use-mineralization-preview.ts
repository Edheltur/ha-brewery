import { computed, nextTick, ref, shallowRef, watch, type Ref } from "vue";
import type { CatalogFailure } from "../../../../shared/components/recipe-screen-ui";
import type { FormValues } from "../../../../shared/forms/models.jsonschema";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import { mineralizationDraft, type MineralizationDraft } from "../../../water/mineralization-draft";
import type { PlanningDraft } from "../../session/planning-draft";
import type { useBatchSession } from "../../session/use-batch-session";
import { waterVolumes } from "./water-volumes";

type Calculation = Commands["brewery/batches/preview_draft_water_plan"]["request"]["calculation"];
type Preview = Commands["brewery/batches/preview_draft_water_plan"]["result"];

export function useMineralizationPreview({
  session,
  id,
  recipeId,
  hass,
  onlineContext,
  hasTargets,
  hasPotassiumTarget,
  applicable,
  scaledDraft,
  planningVolumes,
  blocked,
  uncertainCreation,
  scaleReady,
  animateSection,
  saveDraft,
  leaveAfterMissing,
}: {
  session: ReturnType<typeof useBatchSession>;
  id?: string;
  recipeId: string;
  hass: Readonly<Ref<HomeAssistant | undefined>>;
  onlineContext: Readonly<Ref<boolean>>;
  hasTargets: Readonly<Ref<boolean>>;
  hasPotassiumTarget: Readonly<Ref<boolean>>;
  applicable: Readonly<Ref<boolean>>;
  scaledDraft: Readonly<Ref<FormValues>>;
  planningVolumes: Readonly<Ref<boolean>>;
  blocked: () => boolean;
  uncertainCreation: () => boolean;
  scaleReady: () => boolean;
  animateSection: (section: "mineralization" | "quote") => void;
  saveDraft: (update: Partial<PlanningDraft>) => void;
  leaveAfterMissing: () => void;
}) {
  const { batch, reloadRequired } = session;
  const displayVolumes = computed(() => batch.value?.batch.water_plan);
  const quote = shallowRef<{
    key: string;
    calculation: Calculation;
    preview: Preview;
    recipeRevision: number;
  }>();
  const mineralization = shallowRef<MineralizationDraft>();
  const initialMineralization = shallowRef<MineralizationDraft>();
  const mineralizationFailure = shallowRef<CatalogFailure>();
  const mineralizationStale = ref(false);
  const mineralizationPending = ref(false);
  const mineralizationTrigger = shallowRef<HTMLElement>();
  let mineralizationGeneration = 0;
  let presentedMineralization = false;
  const mineralizationHeading = shallowRef<HTMLElement>();

  function invalidateMineralization() {
    mineralizationGeneration++;
    mineralizationPending.value = false;
    if (quote.value) mineralizationStale.value = true;
    quote.value = undefined;
  }

  function setMineralization(value?: MineralizationDraft) {
    invalidateMineralization();
    if (!value) mineralizationStale.value = false;
    mineralization.value = value;
    mineralizationFailure.value = undefined;
    saveDraft({ mineralization: value ?? null });
  }

  async function toggleMineralization() {
    if (blocked()) return;
    animateSection("mineralization");
    if (mineralization.value) setMineralization();
    else {
      presentedMineralization = false;
      initialMineralization.value = mineralizationDraft(hasPotassiumTarget.value);
      setMineralization(initialMineralization.value);
    }
    await nextTick();
    (mineralization.value ? mineralizationHeading.value : mineralizationTrigger.value)?.focus({
      preventScroll: true,
    });
  }
  const calculation = computed(() => {
    const editor = mineralization.value;
    return applicable.value && hasTargets.value && editor
      ? { preferred_forms: editor.forms }
      : undefined;
  });
  const mineralizationRequest = computed(() => {
    const water = waterVolumes(scaledDraft.value);
    const current = batch.value;
    const recipeRevision = current?.recipe_revision;
    if (!water || recipeRevision === undefined || !calculation.value) return undefined;
    const brew = current?.batch.brew;
    return {
      type: "brewery/batches/preview_draft_water_plan" as const,
      recipe_id: brew && "recipe_id" in brew ? brew.recipe_id : recipeId,
      expected_recipe_revision: recipeRevision,
      ...(current ? { batch_id: current.batch.id, expected_revision: current.revision } : {}),
      ...water,
      calculation: calculation.value,
    };
  });
  const currentQuote = computed(() => {
    const reviewed = quote.value;
    return reviewed && reviewed.key === JSON.stringify(mineralizationRequest.value)
      ? reviewed
      : undefined;
  });
  const replacesSalts = computed(() => {
    const saved = displayVolumes.value?.salt_additions;
    const preview = currentQuote.value?.preview;
    if (!saved || !preview || !Object.keys(saved).length) return false;
    return (["mash", "sparge"] as const).some((vessel) => {
      const masses = preview[vessel]?.masses_g ?? {};
      return [...new Set([...Object.keys(saved), ...Object.keys(masses)])].some(
        (salt) => (saved[salt]?.[vessel]?.value ?? 0) !== (masses[salt] ?? 0),
      );
    });
  });
  const canPreviewMineralization = computed(
    () =>
      planningVolumes.value &&
      !!onlineContext.value &&
      hass.value?.user !== undefined &&
      hass.value.connection?.connected !== false &&
      !!mineralizationRequest.value &&
      !reloadRequired.value &&
      !uncertainCreation() &&
      scaleReady(),
  );

  async function previewMineralization() {
    const request = mineralizationRequest.value;
    const client = hass.value;
    if (!request || !client || !canPreviewMineralization.value || mineralizationPending.value)
      return;
    invalidateMineralization();
    const generation = mineralizationGeneration;
    const epoch = session.connectionEpoch;
    const key = JSON.stringify(request);
    const current = () =>
      !session.disposed &&
      epoch === session.connectionEpoch &&
      generation === mineralizationGeneration &&
      canPreviewMineralization.value &&
      key === JSON.stringify(mineralizationRequest.value);
    mineralizationPending.value = true;
    try {
      // HA attaches the message ID to the object it sends.
      const preview = await callBreweryWS(client, { ...request });
      if (!current()) return;
      mineralizationFailure.value = undefined;
      if (!presentedMineralization) animateSection("quote");
      presentedMineralization = true;
      mineralizationStale.value = false;
      quote.value = {
        key,
        preview,
        calculation: request.calculation,
        recipeRevision: request.expected_recipe_revision,
      };
    } catch (error) {
      if (!current()) return;
      const message = await breweryWsError(client, error);
      if (current()) {
        mineralizationFailure.value = message;
        const code = wsErrorCode(error);
        if (id && code === "batch_not_found") {
          leaveAfterMissing();
          return;
        }
        if (
          code === "planning_conflict" ||
          code === "recipe_scale_outdated" ||
          code === "water_plan_outdated"
        ) {
          reloadRequired.value = true;
        }
      }
    } finally {
      if (generation === mineralizationGeneration) mineralizationPending.value = false;
    }
  }

  function watchMineralization() {
    watch(
      [() => JSON.stringify(mineralizationRequest.value), canPreviewMineralization],
      ([, enabled], _, onCleanup) => {
        invalidateMineralization();
        if (!enabled) return;
        mineralizationFailure.value = undefined;
        const timer = setTimeout(() => void previewMineralization(), 250);
        onCleanup(() => clearTimeout(timer));
      },
      { flush: "post" },
    );
  }

  return {
    quote,
    mineralization,
    initialMineralization,
    mineralizationFailure,
    mineralizationStale,
    mineralizationPending,
    mineralizationHeading,
    mineralizationTrigger,
    invalidateMineralization,
    setMineralization,
    toggleMineralization,
    currentQuote,
    calculation,
    replacesSalts,
    canPreviewMineralization,
    previewMineralization,
    watchMineralization,
    resetMineralizationPresentation() {
      presentedMineralization = false;
    },
  };
}
