<script setup lang="ts">
import { pencilIcon } from "../../shared/components/pencil-icon";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import RecipeHeading from "../recipe/recipe-heading.vue";
import "../../shared/ha/ha-tabs.css";
import { vDescribe } from "../../shared/ha/ha-button-description";
import { warningDescription } from "../brew/brew-display";
import { useStore } from "@nanostores/vue";
import type { CardDeletion, RecipeCreation } from "../catalog/write-operations";
import {
  computed,
  nextTick,
  onScopeDispose,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import BatchCalendar from "./batch-calendar.vue";
import { batchDate, isTerminalStage } from "./batch-calendar";
import { bjcpStyleWithOriginal } from "../../shared/localization/localization";
import { formatDateTime } from "../../shared/formatting/date-time-format";
import type { GrainInput, PlanningDraft, PlanningDrafts, ScaleIntent } from "./planning-draft";
import { collectValues, decimalFormatter } from "../../shared/forms/form-values";

import { recipeMetrics, colorDescription } from "../recipe/recipe-heading";

import BreweryForm from "../../shared/forms/brewery-form.vue";
import StartBrewForm from "./start-brew-form.vue";
import type { StartBrewDraft, StartBrewSession } from "./start-brew-draft";
import type { FormDefinition, FormValues } from "../../shared/forms/models.jsonschema";
import {
  massInGrams,
  createQuantityFormatter,
  createRegionalNumberFormatter,
} from "../../shared/formatting/quantity-format";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../websocket/home-assistant";
import { useHaComponents } from "../../shared/ha/ha-components";
import type { Commands } from "../../websocket/models.jsonschema";
import GrainPlan from "./grain-plan.vue";
import ExpandableSection from "../../shared/components/expandable-section.vue";
import ContextMessage from "../../shared/components/context-message.vue";
import MineralizationFields from "../water/mineralization-fields.vue";
import { mineralizationDraft, type MineralizationDraft } from "../water/mineralization-draft";
import WaterPlanDetails from "../water/water-plan-details.vue";
import { targetsMgL, type Targets } from "../water/water-profile-selection";
import WaterTargets from "../water/water-targets.vue";
import { planningTimestamp } from "./planning-date";
import { batchTabs as tabs, type BatchTab, type BatchCreation } from "./batch-creation";
import { actionFocusAvailable, restoreDeletionFocus } from "../../shared/ha/ha-confirm-deletion";
import MoreActions from "../../shared/components/more-actions.vue";
import WaterSaltTable from "../water/water-salt-table.vue";
import { hasFermentation } from "../fermentation/fermentation-data";
import { useDeletion } from "../catalog/use-deletion";
import IngredientTable from "../recipe/ingredient-table.vue";
import RecipeDiagnostics from "../recipe/recipe-diagnostics.vue";
import RecipeNotes from "../recipe/recipe-notes.vue";
import RecipeIngredients from "../recipe/recipe-ingredients.vue";
import MashPhReference from "../water/mash-ph-reference.vue";
import BatchPreparation from "./batch-preparation.vue";
import type { PreparationSession } from "./preparation-draft";
import TechnologySaveStatus from "./technology-save-status.vue";
import { createShoppingDraft, type ShoppingSession } from "../recipe/shopping-draft";
import RecipeShopping from "../recipe/recipe-shopping.vue";
import RecipeExportActions from "../recipe/recipe-export-actions.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_draft_water_plan"]["request"]["calculation"];
type Scaling = Commands["brewery/batches/preview_scaling"]["result"];
type WaterField = "mash_water_volume" | "sparge_water_volume";
type Preview = Commands["brewery/batches/preview_draft_water_plan"]["result"];

const props = defineProps<{
  recipeId: string;
  initialRead?:
    | { kind: "batch"; result: Batch }
    | { kind: "form"; result: Commands["brewery/batches/create_form"]["result"] };
  batchId?: string;
  technologyReview?: boolean;
  markTechnology?: (batchId: string, state: "pending" | "confirmed" | "uncertain") => void;
  tab?: BatchTab;
  exportLease?: (batchId: string) => {
    current: () => boolean;
    release: () => void;
    reportFailure: (failure: CatalogFailure) => void;
  };
  canBack: boolean;
  deletion: CardDeletion;
  creation: BatchCreation;
  recipeCreation?: RecipeCreation;
  drafts?: PlanningDrafts;
  shoppingSession?: ShoppingSession;
  preparationSession?: PreparationSession;
  startSession?: StartBrewSession;
}>();
const emit = defineEmits<{
  openBrew: [batchId: string, recipeName?: string];
  openJournal: [batchId: string];
  openCompletedReport: [batchId: string, recipeName: string | undefined];
  back: [];
  tab: [tab: BatchTab];
  catalog: [uncertain?: boolean];
}>();
const { opening, hass, i18n, onlineContext, attached } = useRecipeScreenUi();
const id = props.batchId;
const batch = shallowRef<Batch>();
const creationPlan = shallowRef<Commands["brewery/batches/create_form"]["result"]>();
const attempt = useStore(props.creation.state);
const uncertainCreate = computed(() =>
  attempt.value?.phase === "uncertain" ? attempt.value.request : undefined,
);
const restored = shallowRef(hass.value?.user ? props.drafts?.read(props.recipeId, id) : undefined);
let draft: PlanningDraft | undefined = restored.value;
let savingVolumes = false;
let applyingScalePreview = false;
const startDraft = props.startSession?.draft ?? shallowRef<StartBrewDraft>();
const resumeStart = id && startDraft.value?.batchId === id && Boolean(hass.value?.user);
const entry = ref<"date" | "volumes" | "start" | undefined>(
  resumeStart ? "start" : id && draft ? "volumes" : undefined,
);

type AnimatedSection = "volumes" | "mineralization" | "quote";
const animationIntent = ref<AnimatedSection>();
function animateSection(section: AnimatedSection) {
  if (!id || tab.value !== "technology") return;
  animationIntent.value = section;
  void nextTick(() => {
    if (animationIntent.value === section) animationIntent.value = undefined;
  });
}

function openStart() {
  if (!canStart.value || pending.value || reloadRequired.value) return;
  const instruments = batch.value?.start_form?.data.instruments;
  if (!id) return;
  if (entry.value === "volumes") clearDraft();
  startDraft.value = {
    batchId: id,
    instruments: Array.isArray(instruments) ? [...new Set(instruments)] : [],
    expanded: [],
  };
  entry.value = "start";
}

function clearStart() {
  if (startDraft.value?.batchId === id) startDraft.value = undefined;
}

function invalidateStart() {
  clearStart();
  if (entry.value === "start") entry.value = undefined;
}

watch(
  entry,
  (next, previous) => {
    if (previous === "start" && next !== "start") clearStart();
  },
  { flush: "sync" },
);
function saveDraft(update: Partial<PlanningDraft>, source?: "derived") {
  if (disposed || savingVolumes || !hass.value?.user || (id && entry.value !== "volumes")) return;
  draft = { ...draft, ...update };
  props.drafts?.save(props.recipeId, id, draft, applyingScalePreview ? "derived" : source);
}
function saveDraftFocus(focus?: string) {
  saveDraft({ focus }, "derived");
  if (restored.value?.focus) restored.value = { ...restored.value, focus: undefined };
}
function resetDraft() {
  draft = undefined;
  restored.value = undefined;
}
function clearDraft() {
  resetDraft();
  props.drafts?.save(props.recipeId, id);
}
function editVolumes() {
  animateSection("volumes");
  entry.value = "volumes";
  saveDraft({});
}
type GrainDraft = Pick<
  Commands["brewery/batches/preview_grain"]["request"],
  "milling_indices" | "grain_conditioning"
>;
const savedGrainInput = shallowRef<GrainInput>();
const grainEdited = ref(false);
const grainFinishing = ref(false);
const grainEditorVersion = ref(0);
const grainOutdated = computed(
  () => batch.value?.batch.clarifications?.milling_selection_outdated === true,
);
const grainRecipeRevision = computed(() => batch.value?.recipe_revision);
const savedGrain = computed<GrainDraft>(() => {
  const clarifications = batch.value?.batch.clarifications;
  return {
    milling_indices: clarifications?.milling_indices,
    grain_conditioning: clarifications?.grain_conditioning?.value,
  };
});

function changeGrain(draft: GrainDraft, valid: boolean) {
  if (!grainEdited.value || !valid || grainFinishing.value) return;
  const changes: GrainChanges = {};
  if (draft.milling_indices !== undefined) changes.milling_indices = draft.milling_indices;
  const conditioning = savedGrainInput.value?.conditioning;
  if (conditioning !== undefined) changes.grain_conditioning = draft.grain_conditioning ?? null;
  grainEdited.value = false;
  setTechnologyIntent(
    "grain",
    Object.keys(changes).length
      ? {
          type: "brewery/batches/patch_grain",
          changes,
          expected_recipe_revision: grainRecipeRevision.value!,
        }
      : undefined,
  );
}

function editGrainDraft(input: GrainInput) {
  savedGrainInput.value = input;
  grainEdited.value = true;
  setTechnologyIntent("grain", undefined);
}

type GrainChanges = Commands["brewery/batches/patch_grain"]["request"]["changes"];
type CoolingDraft = Commands["brewery/batches/patch_cooling"]["request"]["changes"];
const technologyEditable = computed(() => !!batch.value?.edit_form && !!hass.value?.user);
const coolingFormView = useTemplateRef<InstanceType<typeof BreweryForm>>("coolingFormView");
const coolingChoice = ref<FormValues[string]>();
const coolingNames = new Set(["chiller_type", "use_prechiller"]);
const savedCooling = computed(() => batch.value?.batch.clarifications);
const prechillerSummary = computed(() => {
  const saved = savedCooling.value;
  if (saved?.chiller_type === "none") return i18n.value.t("ui.planning.prechiller_not_applicable");
  if (saved?.use_prechiller === undefined) return i18n.value.t("ui.planning.unknown");
  return i18n.value.t(saved.use_prechiller ? "brew.report.yes" : "brew.report.no");
});

function coolingSchema(base: FormDefinition) {
  return base.schema.filter(
    ({ name }) =>
      coolingNames.has(name) &&
      (name !== "use_prechiller" || (coolingChoice.value ?? base.data.chiller_type) !== "none"),
  );
}

const coolingForm = computed<FormDefinition | undefined>(() => {
  const base = batch.value?.edit_form;
  if (!base) return undefined;
  const schema = coolingSchema(base);
  return schema.length ? { schema, data: base.data } : undefined;
});

function changeCooling(name: string, values: FormValues) {
  const desired = coolingFields(values);
  const changes = coolingChanges.value;
  const field = name === "chiller_type" ? "chiller_type" : "use_prechiller";
  if (field === "chiller_type") {
    coolingChoice.value = values.chiller_type;
    changes.chiller_type = desired.chiller_type ?? null;
  } else changes.use_prechiller = desired.use_prechiller ?? null;
  coolingChanges.value = { ...changes };
  setTechnologyIntent("cooling", {
    type: "brewery/batches/patch_cooling",
    changes: { ...changes },
  });
}

const coolingChanges = shallowRef<CoolingDraft>({});
function coolingFields(values: FormValues): CoolingDraft {
  const { chiller_type, use_prechiller } = values;
  return {
    chiller_type:
      chiller_type === "immersion" ||
      chiller_type === "counterflow" ||
      chiller_type === "plate" ||
      chiller_type === "none"
        ? chiller_type
        : null,
    use_prechiller: typeof use_prechiller === "boolean" ? use_prechiller : null,
  };
}

const mashPhRows: NonNullable<FormDefinition["rows"]> = [["mash_ph_lower", "mash_ph_upper"]];
const mashPhNames = new Set(mashPhRows[0]);
const mashPhFormView = useTemplateRef<InstanceType<typeof BreweryForm>>("mashPhFormView");
const mashPhDraft = shallowRef<FormValues>();
const mashPhBase = computed(() => batch.value?.edit_form);
const mashPhForm = computed<FormDefinition | undefined>(() => {
  const base = mashPhBase.value;
  const schema = base?.schema.filter(({ name }) => mashPhNames.has(name));
  return base && schema?.length ? { data: base.data, schema, rows: mashPhRows } : undefined;
});
const savedMashPh = computed(() => {
  const saved = batch.value?.batch.clarifications?.mash_ph_target;
  const planned = batch.value?.edit_form;
  return saved ?? (planned && mashPhTarget(planned.data));
});
const phNumber = computed(
  () =>
    createRegionalNumberFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 20,
    }).format,
);
const phInputNumber = computed(() => {
  const format = decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format);
  const separator = format(0.1).slice(1, -1);
  return (value: number) => {
    const text = format(value);
    const fraction = text.split(separator)[1];
    return fraction === undefined
      ? `${text}${separator}00`
      : fraction.length === 1
        ? `${text}0`
        : text;
  };
});
const waterEditLabel = computed(() =>
  i18n.value.t(
    displayVolumes.value?.sparge_water_reserve_volume || displayVolumes.value?.salt_additions
      ? "ui.planning.edit_volumes"
      : "ui.planning.add_water_preparation",
  ),
);
const restoreIcon =
  "M13 3a9 9 0 0 0-9 9H1l4 4 4-4H6a7 7 0 1 1 7 7 7 7 0 0 1-4.9-2L6.7 18.4A9 9 0 1 0 13 3m-1 5v5l4.3 2.5.7-1.2-3.5-2.1V8z";
const authorMashPh = computed(() => batch.value?.author_mash_ph);

function mashPhTarget(values: FormValues) {
  const { mash_ph_lower: lower, mash_ph_upper: upper } = values;
  if (
    typeof lower === "number" &&
    typeof upper === "number" &&
    0 <= lower &&
    lower < upper &&
    upper <= 14
  )
    return { lower, upper };
  return undefined;
}

const phCommitted = ref(false);
const phOrderError = computed(() => {
  if (!phCommitted.value || !mashPhDraft.value) return undefined;
  const { mash_ph_lower: lower, mash_ph_upper: upper } = mashPhDraft.value;
  if (
    typeof lower === "number" &&
    typeof upper === "number" &&
    lower <= 14 &&
    upper >= 0 &&
    lower >= upper
  )
    return i18n.value.t("ui.planning.invalid_mash_ph");
  return undefined;
});
const invalidMashPh = computed(
  () => !!mashPhForm.value && !mashPhTarget(mashPhDraft.value ?? mashPhForm.value.data),
);

const mashPhDefaults = computed(() => {
  const defaults = mashPhBase.value?.data;
  const lower = defaults?.mash_ph_lower_default;
  const upper = defaults?.mash_ph_upper_default;
  return typeof lower === "number" && typeof upper === "number" ? { lower, upper } : undefined;
});
const restoreMashPhLabel = computed(() => {
  const defaults = mashPhDefaults.value;
  if (!defaults) return i18n.value.t("ui.planning.mash_ph_target");
  return i18n.value.t("ui.planning.restore_mash_ph", {
    range: `${phInputNumber.value(defaults.lower)}–${phInputNumber.value(defaults.upper)}`,
  });
});
const canRestoreMashPh = computed(() => {
  const defaults = mashPhDefaults.value;
  const current = mashPhDraft.value ?? mashPhForm.value?.data;
  return (
    !!defaults &&
    !reloadRequired.value &&
    (current?.mash_ph_lower !== defaults.lower || current?.mash_ph_upper !== defaults.upper)
  );
});

function restoreMashPh() {
  const defaults = mashPhDefaults.value;
  if (!defaults || !canRestoreMashPh.value) return;
  const values = { mash_ph_lower: defaults.lower, mash_ph_upper: defaults.upper };
  mashPhFormView.value?.setNumbers(values);
  saveMashPh(values);
}

function changeMashPh(_name: string, values: FormValues) {
  phCommitted.value = false;
  mashPhDraft.value = values;
  setTechnologyIntent("mash_ph", undefined);
}

function leaveMashPh(event: FocusEvent) {
  const pair = (event.target as Element).closest(".short-pair");
  if (pair && !pair.contains(event.relatedTarget as Node | null)) phCommitted.value = true;
  if ((event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) return;
  if (mashPhDraft.value) saveMashPh(mashPhDraft.value);
}

function completeMashPhOnEnter(event: KeyboardEvent) {
  if (!mashPhDraft.value || !event.composedPath().some((node) => node instanceof HTMLInputElement))
    return;
  event.preventDefault();
  saveMashPh(mashPhDraft.value);
}

function saveMashPh(values: FormValues) {
  phCommitted.value = true;
  mashPhDraft.value = values;
  const target = mashPhTarget(values);
  if (target)
    setTechnologyIntent("mash_ph", {
      type: "brewery/batches/set_mash_ph_target",
      mash_ph_target: target,
    });
}

type TechnologyGroup = "grain" | "mash_ph" | "cooling";
type TechnologyFailureGroup = TechnologyGroup | "volumes";
type TechnologyCommand = {
  [
    K in
      | "brewery/batches/patch_grain"
      | "brewery/batches/set_mash_ph_target"
      | "brewery/batches/patch_cooling"
  ]: { type: K } & Omit<Commands[K]["request"], "batch_id" | "expected_revision">;
}[
  | "brewery/batches/patch_grain"
  | "brewery/batches/set_mash_ph_target"
  | "brewery/batches/patch_cooling"];
const technologyIntents = shallowRef(new Map<TechnologyGroup, TechnologyCommand>());
const technologyFlight = shallowRef<TechnologyGroup>();
const technologySaving = useDelayedPending(
  () => !!technologyFlight.value && technologyFlight.value !== "grain",
);
const grainSaving = useDelayedPending(() => technologyFlight.value === "grain", 500);
const technologyFailure = shallowRef<{ group: TechnologyFailureGroup; uncertain: boolean }>();
const phEditorVersion = ref(0);
const coolingEditorVersion = ref(0);

const technologyBases = new WeakMap<TechnologyCommand, string>();

function technologyBasis(group: TechnologyGroup, plan: Batch | undefined) {
  const values = plan?.batch.clarifications;
  switch (group) {
    case "grain":
      return JSON.stringify([
        plan?.recipe_revision,
        plan?.batch.recipe_scale ?? 1,
        values?.milling_indices,
        values?.grain_conditioning?.value,
      ]);
    case "mash_ph":
      return (
        JSON.stringify(
          values?.mash_ph_target ?? (plan?.edit_form && mashPhTarget(plan.edit_form.data)),
        ) ?? ""
      );
    case "cooling":
      return JSON.stringify([values?.chiller_type, values?.use_prechiller]);
  }
}

function setTechnologyIntent(group: TechnologyGroup, command: TechnologyCommand | undefined) {
  const next = new Map(technologyIntents.value);
  if (command) {
    technologyBases.set(command, technologyBasis(group, batch.value));
    next.set(group, command);
  } else next.delete(group);
  technologyIntents.value = next;
}

function discardTechnology(group: TechnologyGroup) {
  if (technologyFlight.value === group) return;
  setTechnologyIntent(group, undefined);
  if (technologyFailure.value?.group === group) technologyFailure.value = undefined;
  if (group === "grain") {
    grainEdited.value = false;
    grainFinishing.value = false;
    savedGrainInput.value = undefined;
    grainEditorVersion.value++;
  }
  if (group === "mash_ph") mashPhDraft.value = undefined;
  if (group === "cooling") {
    coolingChanges.value = {};
    coolingChoice.value = undefined;
  }
  if (group === "mash_ph") phEditorVersion.value++;
  if (group === "cooling") coolingEditorVersion.value++;
}

function leavePlanning() {
  if (technologyBlocked()) selectTab("technology");
  else emit("back");
}

function technologyBlocked() {
  return !!(
    grainEdited.value ||
    mashPhDraft.value ||
    technologyIntents.value.size ||
    technologyFlight.value ||
    reconcileTechnology.value ||
    technologyFailure.value ||
    props.technologyReview
  );
}

function technologyDelta(intent: TechnologyCommand, current: Batch): TechnologyCommand | undefined {
  const saved = current.batch.clarifications;
  switch (intent.type) {
    case "brewery/batches/patch_cooling": {
      const changes = { ...intent.changes };
      // Hiding the switch preserves its draft until the server confirms the chiller change.
      if (changes.chiller_type === "none") delete changes.use_prechiller;
      if (changes.chiller_type === (saved?.chiller_type ?? null)) delete changes.chiller_type;
      if (changes.use_prechiller === (saved?.use_prechiller ?? null)) delete changes.use_prechiller;
      return Object.keys(changes).length ? { ...intent, changes } : undefined;
    }
    case "brewery/batches/patch_grain": {
      const changes = { ...intent.changes };
      if (JSON.stringify(changes.milling_indices) === JSON.stringify(saved?.milling_indices))
        delete changes.milling_indices;
      if (changes.grain_conditioning === (saved?.grain_conditioning?.value ?? null))
        delete changes.grain_conditioning;
      return Object.keys(changes).length ? { ...intent, changes } : undefined;
    }
    case "brewery/batches/set_mash_ph_target":
      return intent.mash_ph_target.lower === savedMashPh.value?.lower &&
        intent.mash_ph_target.upper === savedMashPh.value.upper
        ? undefined
        : intent;
  }
}

const reconcileTechnology = shallowRef<() => void>();
// Validation, authorization and pre-write domain failures from the planning handler.
// Revision conflicts still require a fresh plan before another submission.
const definiteTechnologyRejections = new Set([
  "unauthorized",
  "invalid_format",
  "planning_unavailable",
  "batch_not_found",
  "batch_started",
  "recipe_not_found",
  "invalid_planning",
  "invalid_planning_field",
  "milling_selection_outdated",
]);
const definiteWaterRejections = new Set([
  ...definiteTechnologyRejections,
  "planning_conflict",
  "unscalable_ingredient",
  "water_plan_outdated",
  "salt_optimization_failed",
]);

async function flushTechnology() {
  const next = technologyIntents.value.entries().next().value;
  const current = batch.value;
  if (
    !next ||
    !current?.edit_form ||
    pending.value ||
    running.value ||
    reloadRequired.value ||
    disposed ||
    !onlineContext.value ||
    !hass.value?.user ||
    technologyFailure.value ||
    reconcileTechnology.value ||
    props.technologyReview
  )
    return;
  const [group, intent] = next;
  if (group === "grain" && grainEdited.value) return;
  if (
    intent.type === "brewery/batches/patch_grain" &&
    intent.expected_recipe_revision !== current.recipe_revision
  ) {
    technologyFailure.value = { group, uncertain: false };
    return;
  }
  const command = technologyDelta(intent, current);
  if (!command) {
    setTechnologyIntent(group, undefined);
    if (group === "mash_ph") mashPhDraft.value = undefined;
    if (group === "cooling") {
      coolingChanges.value = {};
      coolingFormView.value?.setBoolean(
        "use_prechiller",
        savedCooling.value?.use_prechiller === true,
      );
    }
    return;
  }
  const basis = technologyBasis(group, current);
  if (technologyBases.get(intent) !== basis) {
    technologyFailure.value = { group, uncertain: true };
    return;
  }
  await run(async (client) => {
    const epoch = connectionEpoch;
    const mark = props.markTechnology;
    technologyFlight.value = group;
    mark?.(current.batch.id, "pending");
    const submittedPh = mashPhDraft.value;
    try {
      const confirmed = await callBreweryWS(client, { ...command, ...revision(current) }).catch(
        (error: unknown) => {
          if (disposed) return;
          const code = wsErrorCode(error);
          const uncertain =
            epoch !== connectionEpoch ||
            typeof code !== "string" ||
            !definiteTechnologyRejections.has(code);
          mark?.(current.batch.id, uncertain ? "uncertain" : "confirmed");
          if (!uncertain && code === "batch_started") {
            setTechnologyIntent(group, undefined);
            reloadRequired.value = true;
            refreshOnIdle = true;
            return;
          }
          technologyFailure.value = { group, uncertain };
          if (uncertain) reloadRequired.value = true;
          if (epoch === connectionEpoch && code === "batch_not_found") leaveAfterMissing();
        },
      );
      if (!confirmed || disposed) return;
      // The ACK belongs to this runtime. Apply it only against a fresh snapshot
      // from the current attachment if the host or connection changed.
      reconcileTechnology.value = () => {
        reconcileTechnology.value = undefined;
        const latest = technologyIntents.value.get(group);
        const submittedIsLatest = latest === intent;
        if (submittedIsLatest) {
          setTechnologyIntent(group, undefined);
          if (group === "mash_ph" && mashPhDraft.value === submittedPh)
            mashPhDraft.value = undefined;
          if (group === "cooling") coolingChanges.value = {};
        }
        if (
          batch.value?.revision !== confirmed.revision ||
          (batch.value?.recipe_revision !== current.recipe_revision &&
            technologyIntents.value.size > 0)
        ) {
          const queued = technologyIntents.value.keys().next().value;
          technologyFailure.value = queued ? { group: queued, uncertain: true } : undefined;
          mark?.(current.batch.id, queued ? "uncertain" : "confirmed");
          return;
        }
        mark?.(current.batch.id, "confirmed");
        if (technologyFailure.value?.group === group) technologyFailure.value = undefined;
        if (latest && latest !== intent && technologyBases.get(latest) === basis)
          technologyBases.set(latest, technologyBasis(group, batch.value));
        if (
          group === "cooling" &&
          (latest === intent ||
            (latest?.type === "brewery/batches/patch_cooling" &&
              latest.changes.use_prechiller === undefined))
        )
          coolingFormView.value?.setBoolean(
            "use_prechiller",
            savedCooling.value?.use_prechiller === true,
          );
      };
      if (epoch !== connectionEpoch) return;
      try {
        await read(client, true);
      } catch {
        // The write already has an ACK. Retry only the read against the current host.
        if (!disposed) {
          technologyFailure.value = { group, uncertain: true };
          reloadRequired.value = true;
        }
        return;
      }
      if (!disposed && epoch === connectionEpoch) reconcileTechnology.value?.();
    } finally {
      if (!reconcileTechnology.value && (disposed || epoch !== connectionEpoch)) {
        mark?.(current.batch.id, "uncertain");
        if (!disposed) technologyFailure.value = { group, uncertain: true };
      }
      technologyFlight.value = undefined;
    }
  });
}

function retryTechnology() {
  const state = technologyFailure.value;
  if (!state && !props.technologyReview) return;
  if (reconcileTechnology.value) {
    void run(refresh, true);
    return;
  }
  if (state && !state.uncertain) {
    technologyFailure.value = undefined;
    return;
  }
  void run(async (client) => {
    const epoch = connectionEpoch;
    await refresh(client);
    if (disposed || epoch !== connectionEpoch || reloadRequired.value) return;
    if (state?.group === "volumes") technologyFailure.value = undefined;
    else if (state) {
      const intent = technologyIntents.value.get(state.group);
      const current = batch.value;
      if (intent && current && technologyDelta(intent, current)) {
        technologyBases.set(intent, technologyBasis(state.group, current));
        technologyFailure.value = { group: state.group, uncertain: false };
      } else if (intent) discardTechnology(state.group);
      else technologyFailure.value = undefined;
    }
    if (id) props.markTechnology?.(id, "confirmed");
  }, true);
}

const quote = shallowRef<{
  key: string;
  calculation: Calculation;
  preview: Preview;
  recipeRevision: number;
}>();
const mineralization = shallowRef<MineralizationDraft>();
let initialMineralization: MineralizationDraft;
const mineralizationFailure = shallowRef<CatalogFailure>();
const mineralizationStale = ref(false);
const mineralizationPending = ref(false);
const mineralizationTrigger = useTemplateRef<HTMLElement>("mineralizationTrigger");
const closeIcon =
  "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z";
let mineralizationGeneration = 0;
const selectedRemovalContext = ref<string>();
let presentedMineralization = false;
const mineralizationHeading = useTemplateRef<HTMLElement>("mineralizationHeading");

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
  if (pending.value || uncertainCreate.value) return;
  animateSection("mineralization");
  if (mineralization.value) setMineralization();
  else {
    presentedMineralization = false;
    initialMineralization = mineralizationDraft();
    setMineralization(initialMineralization);
  }
  await nextTick();
  (mineralization.value ? mineralizationHeading.value : mineralizationTrigger.value)?.focus({
    preventScroll: true,
  });
}
const targets = computed<Targets>(() => {
  const planned = batch.value?.water_targets;
  return planned ?? targetsMgL(savedRecipe.value?.target_ions);
});
const hasTargets = computed(() => Object.keys(targets.value).length > 0);
const running = ref(false);
const refreshing = ref(false);
const refreshingShopping = ref(false);
const shoppingDraft = (id && props.shoppingSession?.draft) || createShoppingDraft();
const shopping = computed(() => shoppingDraft.value?.sending ?? false);
const preparationPending = ref(false);
const preparationPlan = computed(() => {
  const plan = batch.value;
  return plan?.recipe_revision !== undefined && plan.preparation_tasks?.length
    ? {
        revision: plan.revision,
        recipeRevision: plan.recipe_revision,
        suggestions: plan.preparation_tasks,
      }
    : undefined;
});
const mountedPreparationPlan = computed<NonNullable<typeof preparationPlan.value> | undefined>(
  (previous) => preparationPlan.value ?? (preparationPending.value ? previous : undefined),
);

const preparation = useTemplateRef<InstanceType<typeof BatchPreparation>>("preparation");
function reloadPreparation() {
  void run(async (client) => {
    await read(client, true);
    if (!disposed && !reloadRequired.value) preparation.value?.clearStale();
  });
}
const exporter = useTemplateRef<InstanceType<typeof RecipeExportActions>>("exporter");
const exportPending = computed(() => Boolean(exporter.value?.downloading));
const menuDisabled = computed(
  () =>
    pending.value ||
    confirming.value ||
    reloadRequired.value ||
    Boolean(exporter.value?.pending && !exportPending.value),
);
const busy = computed(
  () =>
    (running.value && !refreshing.value) ||
    shopping.value ||
    preparationPending.value ||
    attempt.value?.phase === "pending",
);
const pending = computed(() => busy.value || deletePending.value);
defineExpose({ pending: computed(() => pending.value || technologyBlocked()) });
const reloadRequired = ref(false);
const failure = shallowRef<CatalogFailure>();
const reason = ref<"invalid_date" | "conflict" | "outdated">();
let disposed = false;
let connectionEpoch = 0;
let refreshOnIdle = false;
let refreshToken: symbol | undefined;
onScopeDispose(() => {
  disposed = true;
  if (attached()) clearStart();
});
const brew = computed(() => batch.value?.batch.brew);
const terminal = computed(() => {
  const current = batch.value?.batch.brew;
  if (!current || !("recipe" in current)) return undefined;
  const last = current.journal?.findLast((entry) => entry.type === "transition");
  return last?.type === "transition" && isTerminalStage(last.to) ? last : undefined;
});
const batchState = computed(() => {
  if (batch.value?.completed_brew) return "completed";
  if (terminal.value?.to === "cancelled") return "cancelled";
  return brew.value && "recipe" in brew.value ? "active" : "planned";
});
const exportStart = computed(() => {
  const current = brew.value;
  if (batchState.value === "planned") return current?.planned_at;
  return current && "started_at" in current ? current.started_at : undefined;
});
const canDelete = computed(
  () =>
    Boolean(id && batch.value && !reloadRequired.value) &&
    (batchState.value === "planned" || isTerminalStage(batchState.value)),
);
const {
  ask,
  components: dialog,
  confirming,
  failure: deleteFailure,
  pending: deletePending,
  uncertain,
  leave: leaveAfterMissing,
} = useDeletion({
  operation: props.deletion,
  kind: "batch",
  available: () => canDelete.value,
  busy: () => busy.value,
  refresh: async (client, stillCurrent) => {
    try {
      await read(client);
    } catch (error) {
      if (!stillCurrent()) return false;
      const message = await breweryWsError(client, error);
      if (!stillCurrent()) return false;
      failure.value = message;
      throw error;
    }
  },
  leave: (uncertain) => emit("catalog", uncertain),
});

function askDelete(trigger: HTMLElement) {
  const current = batch.value;
  const client = hass.value;
  if (!current || !client) return;
  const state = batchState.value;
  const currentBrew = current.batch.brew;
  const date =
    isTerminalStage(state) && "started_at" in currentBrew
      ? currentBrew.started_at
      : currentBrew.planned_at;
  const name = "recipe" in currentBrew ? currentBrew.recipe.beerjson.name : current.recipe_name;
  if (name === undefined) return;
  const key = isTerminalStage(state)
    ? (`ui.deletion.${state}_batch_prompt` as const)
    : "ui.deletion.batch_prompt";
  const text = i18n.value.t(key, { name, date: formatDateTime(date, client) ?? date });
  const preparedFermentation =
    isTerminalStage(state) &&
    currentBrew.journal?.some(
      (entry) =>
        entry.type === "transfer" && entry.fermentation_batch_id && !hasFermentation(entry),
    );
  const prompt = preparedFermentation
    ? `${text} ${i18n.value.t("ui.deletion.prepared_fermentation_warning")}`
    : text;
  ask(trigger, prompt, (client) =>
    callBreweryWS(client, {
      type: "brewery/batches/delete",
      ...revision(current),
    }),
  );
}

const localTab = ref<BatchTab>(id && draft ? "technology" : "overview");
const tab = computed({
  get: () => props.tab ?? localTab.value,
  set(value: BatchTab) {
    localTab.value = value;
    emit("tab", value);
  },
});
const tablist = useTemplateRef<HTMLElement>("tablist");

function selectTab(name: string) {
  const item = tabs.find((entry) => entry === name);
  if (!item || item === tab.value) return;
  if (tab.value === "technology" && mashPhDraft.value) saveMashPh(mashPhDraft.value);
  tab.value = item;
}

const displayDate = computed(() => {
  const current = batch.value?.batch.brew;
  return batchDate({
    status: batchState.value,
    planned_at: current?.planned_at,
    started_at: current && "started_at" in current ? current.started_at : undefined,
    ended_at: terminal.value?.occurred_at,
  });
});
const batchTimeZone = ref<string>();
const historicalDates = computed(() => {
  const current = brew.value;
  if (!current || !("started_at" in current)) return [];
  const dates = [{ label: "brew.fields.planned_at" as const, date: current.planned_at }];
  return isTerminalStage(batchState.value)
    ? [...dates, { label: "brew.fields.started_at" as const, date: current.started_at }]
    : dates;
});
const savedDoses = computed(() =>
  (["mash", "sparge"] as const).flatMap((vessel) =>
    Object.entries(displayVolumes.value?.salt_additions ?? {}).flatMap(([salt, amounts]) => {
      const mass = amounts[vessel];
      return mass ? [{ salt, vessel, mass }] : [];
    }),
  ),
);

function selectMoreAction(
  action: string,
  trigger: HTMLElement,
  download: InstanceType<typeof RecipeExportActions>["download"],
  openCreation: () => void,
  openRecipe: () => void,
) {
  if (!id || menuDisabled.value || tab.value !== "overview") return;
  switch (action) {
    case "export":
      if (!running.value && !exportPending.value) void exportBatch(trigger, download);
      break;
    case "create":
      openCreation();
      break;
    case "recipe":
      openRecipe();
      break;
    case "reschedule":
      if (dateForm.value) entry.value = "date";
      break;
    case "delete":
      askDelete(trigger);
      break;
    case "journal":
      if (batchState.value !== "planned") emit("openJournal", id);
      break;
    case "report":
      if (batchState.value === "cancelled") emit("openCompletedReport", id, recipeName.value);
      break;
  }
}

async function exportBatch(
  trigger: HTMLElement,
  download: InstanceType<typeof RecipeExportActions>["download"],
) {
  const epoch = connectionEpoch;
  const isCurrent = () => !disposed && epoch === connectionEpoch && trigger.isConnected;
  const lease = id ? props.exportLease?.(id) : undefined;
  try {
    await download(lease?.current ?? isCurrent, lease?.reportFailure);
  } finally {
    lease?.release();
  }
  await nextTick();
  await restoreDeletionFocus(
    trigger,
    () =>
      isCurrent() && tab.value === "overview" && !pending.value && actionFocusAvailable(trigger),
  );
}

const status = computed(() => batch.value?.water_plan_status);
const waterBlock = computed(() => {
  const state = status.value;
  return state === "volumes_required" ||
    state === "required" ||
    (state === "outdated" && hasTargets.value)
    ? state
    : undefined;
});
const overview = useTemplateRef<HTMLElement>("overview");
const batchHeading = useTemplateRef<HTMLElement>("batchHeading");
function restoreOverviewFocus() {
  void nextTick(() => (batchHeading.value ?? overview.value)?.focus({ preventScroll: true }));
}

const startDiagnosticReasons = computed(() =>
  (reloadRequired.value ? [] : (batch.value?.diagnostics ?? []))
    .filter((group) => group.actions?.includes("start"))
    .map((group) =>
      group.code === "unsupported_mash"
        ? ("recipe.diagnostics.detail_unsupported_mash" as const)
        : ("recipe.diagnostics.detail_invalid_grain" as const),
    ),
);
const canStart = computed(
  () =>
    status.value !== undefined &&
    !batch.value?.scaling_outdated &&
    !startDiagnosticReasons.value.length &&
    !technologyBlocked() &&
    !waterDirty.value &&
    !activeScale.value &&
    !mineralizationPending.value &&
    !waterBlock.value,
);
const startReasons = computed(() => {
  const block = waterBlock.value;
  return (
    [
      ...startDiagnosticReasons.value,
      batch.value?.scaling_outdated && "ui.planning.scaling_outdated",
      block === "required"
        ? "ui.planning.mineralization_missing"
        : block && (`ui.planning.status.${block}` as const),
      (technologyBlocked() ||
        waterDirty.value ||
        activeScale.value ||
        mineralizationPending.value) &&
        "ui.planning.technology_unconfirmed",
    ] as const
  ).filter((reason) => reason !== false && reason !== undefined);
});
const startDescription = computed(() =>
  startReasons.value.map((reason) => i18n.value.t(reason)).join(". "),
);
const volumes = [
  "mash_water_volume",
  "sparge_water_volume",
  "sparge_water_reserve_volume",
] as const;
const waterVolumeLabels = [
  "ui.planning.water_mash_label",
  "ui.planning.water_sparge_label",
  "ui.planning.water_reserve_label",
] as const;
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, hass.value!.language, hass.value?.locale?.number_format),
);

const dateForm = computed<FormDefinition | undefined>(() => {
  const base = batch.value?.edit_form;
  if (!hass.value?.user || !base) return undefined;
  const field = base.schema.find(({ name }) => name === "planned_at");
  return field ? { data: base.data, schema: [field] } : undefined;
});

watch(dateForm, (form) => {
  if (!form && entry.value === "date") entry.value = undefined;
});

const form = computed<FormDefinition | undefined>(() => {
  const base = batch.value?.edit_form;
  if (!base || entry.value !== "volumes") return undefined;
  return {
    schema: base.schema.filter(
      ({ name }) => !coolingNames.has(name) && !mashPhNames.has(name) && name !== "planned_at",
    ),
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
  if (basis?.mash === null && basis.sparge === null) return "ui.planning.scale_basis_unknown";
  if (basis?.mash === null) return "ui.planning.scale_mash_unknown";
  if (basis?.sparge === null) return "ui.planning.scale_sparge_unknown";
  if (basis?.mash === 0 && basis.sparge === 0) return "ui.planning.scale_basis_zero";
  return "ui.planning.scale_unavailable";
});
const scaleUnavailableView = useTemplateRef<HTMLElement>("scaleUnavailableView");
const { stateOf: scaleControlState } = useHaComponents(
  () => (unavailableScale.value ? ["selector", "boolean"] : []),
  () => hass.value,
  () => scaleUnavailableView.value,
);
const waterEditTrigger = useTemplateRef<HTMLElement>("waterEditTrigger");

const creationFields = computed(() => {
  const base = creationPlan.value?.form;
  if (!base) return undefined;
  const { planned_at } = base.data;
  const data: FormValues = planned_at === undefined ? {} : { planned_at };
  const defaults: FormValues = {};
  const schema = base.schema.flatMap((field) => {
    if (field.name === "planned_at") return [field];
    if (!volumes.some((name) => name === field.name)) return [];
    const { values, errors } = collectValues([field], base.data);
    if (!errors[field.name]) {
      Object.assign(defaults, values);
      return [];
    }
    return field.name === "sparge_water_reserve_volume" || "depends_on" in field
      ? []
      : [{ ...field, helper_key: "ui.planning.volume_input_needed" }];
  });
  return { definition: { schema, data }, defaults, key: schema.map(({ name }) => name).join(",") };
});

const creationHeading = computed(() => creationPlan.value?.recipe_heading);
const creationMetrics = computed(() => {
  const heading = creationHeading.value;
  if (!heading) return "";
  const size = creationPlan.value?.batch_size;
  return [
    heading.style,
    size && formatter.value.quantity(size, "recipeTarget"),
    ...recipeMetrics(heading, formatter.value),
  ]
    .filter(Boolean)
    .join(" · ");
});

const formView = shallowRef<InstanceType<typeof BreweryForm>>();
const scaling = shallowRef<Scaling>();
const scaleError = shallowRef<CatalogFailure>();
const failedScale = ref<ScaleIntent | "invalid">();
const activeScale = ref<ScaleIntent>();
const waterNumber = computed(
  () =>
    createRegionalNumberFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format, {
      maximumFractionDigits: 2,
      useGrouping: false,
      numberingSystem: "latn",
    }).format,
);
const scaleWaiting = computed(() => activeScale.value !== undefined);
const scaleRequired = ref(
  Boolean(draft?.scalePreview || draft?.restoreVolumes || draft?.form?.edits?.scale_recipe),
);
const planningVolumes = computed(() => entry.value === "volumes");
const scaledDraft = shallowRef<FormValues>({});
const waterTouched = ref(false);
const waterDirty = computed(() => {
  const view = formView.value;
  if (!form.value || !view) return false;
  const confirmed = collectValues(form.value.schema, form.value.data).values;
  const changedVolume = volumes.some((name) => scaledDraft.value[name] !== confirmed[name]);
  const invalidVolume = volumes.some(
    (name) => scaledDraft.value[name] === undefined && view.hasNumberText(name),
  );
  const changedScale =
    hasScaleField.value &&
    (scaledDraft.value.scale_recipe === true) !== (confirmed.scale_recipe === true);
  const editor = mineralization.value;
  return (
    invalidVolume ||
    (waterTouched.value && (changedVolume || changedScale)) ||
    !!quote.value ||
    removeLegacySalts.value ||
    (!!editor && JSON.stringify(editor.forms) !== JSON.stringify(initialMineralization.forms))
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
  const saved = draft?.removeSaltsContext;
  if (saved !== undefined && saved !== legacySaltContext.value) chooseLegacySaltRemoval(false);
  else selectedRemovalContext.value = saved;
}

const calculation = computed(() => {
  const editor = mineralization.value;
  return hasTargets.value && editor ? { preferred_forms: editor.forms } : undefined;
});
const mineralizationRequest = computed(() => {
  const water = waterVolumes(scaledDraft.value);
  const current = batch.value;
  const recipeRevision = current?.recipe_revision;
  if (!water || recipeRevision === undefined || !calculation.value) return undefined;
  const brew = current?.batch.brew;
  return {
    type: "brewery/batches/preview_draft_water_plan" as const,
    recipe_id: brew && "recipe_id" in brew ? brew.recipe_id : props.recipeId,
    expected_recipe_revision: recipeRevision,
    ...(current ? revision(current) : {}),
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
    !uncertainCreate.value &&
    (!scaleRequired.value || !!scaling.value),
);

let scaleRequest = 0;
let interruptedScale: ScaleIntent | undefined;
let anchor: WaterField = "mash_water_volume";

const originalVolumes = computed(() => {
  const basis = batch.value?.original_water_volumes;
  return { mash_water_volume: basis?.mash, sparge_water_volume: basis?.sparge };
});

const incompatibleVolumes = computed(
  () =>
    scaledDraft.value.scale_recipe === true &&
    (["mash_water_volume", "sparge_water_volume"] as const).some((field) => {
      const volume = scaledDraft.value[field];
      return originalVolumes.value[field] === 0 && typeof volume === "number" && volume !== 0;
    }),
);

function positiveOriginal(field: WaterField) {
  const volume = originalVolumes.value[field];
  return typeof volume === "number" && volume > 0;
}

function defaultAnchor(): WaterField {
  return positiveOriginal("mash_water_volume") ? "mash_water_volume" : "sparge_water_volume";
}

watch(
  [formView, () => props.recipeId],
  () => {
    scaleRequest++;
    interruptedScale = undefined;
    invalidateMineralization();
    presentedMineralization = false;
    scaling.value = undefined;
    activeScale.value = undefined;
    scaleError.value = undefined;
    failedScale.value = undefined;
    scaledDraft.value = formView.value?.values() ?? {};
    mineralizationFailure.value = undefined;
    mineralizationStale.value = false;
    const previous = restored.value?.form;
    waterTouched.value = Boolean(previous && Object.keys(previous.edits ?? {}).length);
    initialMineralization = mineralizationDraft(previous);
    if (formView.value && planningVolumes.value) restoreLegacySaltRemoval();
    else selectedRemovalContext.value = undefined;
    mineralization.value =
      formView.value &&
      planningVolumes.value &&
      hasTargets.value &&
      restored.value?.mineralization !== null
        ? (restored.value?.mineralization ?? initialMineralization)
        : undefined;
    const savedPreview = restored.value?.scalePreview;
    scaleRequired.value = Boolean(
      savedPreview || restored.value?.restoreVolumes || scaledDraft.value.scale_recipe,
    );
    anchor = restored.value?.anchor ?? defaultAnchor();
    if (formView.value) {
      if (!id || !draft) saveDraft({});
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
    } else restored.value = draft;
  },
  { flush: "post" },
);

function changePlanningForm(name: string, values: FormValues) {
  if (!planningVolumes.value) return;
  waterTouched.value = true;
  scaledDraft.value = values;
  if (name === "scale_recipe") anchor = defaultAnchor();
  else if (name === "mash_water_volume" || name === "sparge_water_volume") {
    if (values.scale_recipe && !positiveOriginal(name)) {
      if (originalVolumes.value[name] === 0 && values[name] === 0) {
        void previewScale();
        return;
      }
      scaleRequired.value = true;
      saveDraft({
        anchor,
        restoreVolumes: undefined,
        scalePreview: { intent: "preview", phase: "invalid" },
      });
      failedScale.value = "invalid";
      scaleRequest++;
      interruptedScale = undefined;
      scaling.value = undefined;
      activeScale.value = undefined;
      scaleError.value = {};
      return;
    }
    anchor = name;
  } else if (name !== "sparge_water_reserve_volume") return;

  saveDraft({ anchor, restoreVolumes: undefined });
  if (name === "scale_recipe" || values.scale_recipe || scaleRequired.value || scaling.value) {
    void previewScale();
  }
}

function changeVolumeText(name: string, values: FormValues) {
  if (!volumes.some((field) => field === name)) return;
  waterTouched.value = true;
  if (activeScale.value === "restore" || interruptedScale === "restore")
    changePlanningForm(name, values);
}

function restoreWaterVolumes() {
  waterTouched.value = true;
  void previewScale(true);
}

async function previewScale(restore = false) {
  const invalidVolumes = failedScale.value === "invalid" && incompatibleVolumes.value;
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
  const recipeId = props.recipeId;
  const enabled = hasScaleField.value && values.scale_recipe === true;
  const volume = values[anchor];
  const reserve = values.sparge_water_reserve_volume;
  if (!client || !view) return;
  if (
    typeof reserve !== "number" ||
    (enabled &&
      !restore &&
      (invalidVolumes || typeof volume !== "number" || !positiveOriginal(anchor)))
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
      ...(current ? revision(current) : {}),
      expected_recipe_revision: current?.recipe_revision,
      enabled,
      anchor: restore
        ? "restore"
        : enabled
          ? anchor === "mash_water_volume"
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
      disposed ||
      request !== scaleRequest ||
      view !== formView.value ||
      recipeId !== props.recipeId
    )
      return;
    if (result.volumes) {
      const patch: Record<string, number | undefined> = {};
      if (restore || anchor === "sparge_water_volume")
        patch.mash_water_volume = result.volumes.mash ?? undefined;
      if (restore || anchor === "mash_water_volume")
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
    if (disposed || request !== scaleRequest || view !== formView.value) return;
    activeScale.value = undefined;
    markFailed("failed");
    const localized = await breweryWsError(client, error);
    if (!disposed && request === scaleRequest && view === formView.value)
      scaleError.value = localized;
  } finally {
    if (!disposed && request === scaleRequest) activeScale.value = undefined;
  }
}

async function cancelForm() {
  const group = entry.value;
  if (group === "volumes") animateSection(group);
  const closeWater = planningVolumes.value;
  if (!id || closeWater) clearDraft();
  scaleRequest++;
  invalidateMineralization();
  if (entry.value) entry.value = undefined;
  else emit("back");
  if (closeWater) {
    await nextTick();
    waterEditTrigger.value?.focus({ preventScroll: true });
  }
}

const savedRecipe = computed(() => {
  const brew = batch.value?.batch.brew;
  return brew && "recipe" in brew ? brew.recipe : batch.value?.effective_recipe;
});
const recipeName = computed(
  () =>
    savedRecipe.value?.beerjson.name ?? batch.value?.recipe_name ?? creationPlan.value?.recipe_name,
);
const displayVolumes = computed(() => batch.value?.batch.water_plan);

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
const draftRatio = computed(() => mashRatio(draftWater.value, effectivePreview.value));

function totalWater(water: ReturnType<typeof waterVolumes>) {
  if (water)
    return water.mash_water_volume + water.sparge_water_volume + water.sparge_water_reserve_volume;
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

let initialRead = props.initialRead;

async function read(client: HomeAssistant, preserveForm = false) {
  if (!onlineContext.value || disposed) return;
  client = hass.value ?? client;
  const epoch = connectionEpoch;
  if (!preserveForm) reloadRequired.value = true;
  const seed = initialRead;
  initialRead = undefined;
  if (id) {
    const result =
      seed?.kind === "batch"
        ? seed.result
        : await callBreweryWS(client, { type: "brewery/batches/get", batch_id: id });
    if (disposed || epoch !== connectionEpoch) return;
    batchTimeZone.value = client.config?.time_zone ?? "UTC";
    batch.value = result;
    if (entry.value === "volumes" && !result.edit_form) {
      clearDraft();
      entry.value = undefined;
    }
    if (!result.start_form || !result.edit_form) invalidateStart();
  } else {
    const result =
      seed?.kind === "form"
        ? seed.result
        : await callBreweryWS(client, {
            type: "brewery/batches/create_form",
            recipe_id: props.recipeId,
          });
    if (disposed || epoch !== connectionEpoch) return;
    const previousKey = creationFields.value?.key;
    creationPlan.value = result;
    const fields = creationFields.value;
    if (fields && fields.key !== previousKey) {
      // The form owns its input state until the set of fields changes.
      const names = new Set(fields.definition.schema.map(({ name }) => name));
      const applicable = <T>(values?: Record<string, T>) =>
        Object.fromEntries(Object.entries(values ?? {}).filter(([name]) => names.has(name)));
      saveDraft({
        form: { edits: applicable(draft?.form?.edits), numbers: applicable(draft?.form?.numbers) },
        focus: draft?.focus && names.has(draft.focus) ? draft.focus : undefined,
      });
      restored.value = draft;
    }
  }
  reloadRequired.value = false;
}

const showReloadRetry = computed(
  () =>
    reloadRequired.value &&
    !running.value &&
    !pending.value &&
    hass.value?.connection?.connected !== false,
);
const retryAfterContent = computed(
  () =>
    (!id && Boolean(creationFields.value)) ||
    Boolean(batch.value && tab.value === "technology" && !entry.value),
);
const reloadRetry = useTemplateRef<HTMLElement>("reloadRetry");
const creationHeadingView = useTemplateRef<HTMLElement>("creationHeadingView");
const grainHeading = useTemplateRef<HTMLElement>("grainHeading");
watch(
  showReloadRetry,
  (visible) => {
    const retry = reloadRetry.value;
    const root = retry?.getRootNode();
    if (
      visible ||
      !(root instanceof ShadowRoot || root instanceof Document) ||
      root.activeElement !== retry
    )
      return;
    const target =
      (!id
        ? creationHeadingView.value
        : tab.value === "technology"
          ? grainHeading.value
          : undefined) ?? tablist.value?.querySelector<HTMLElement>(`[panel="${tab.value}"]`);
    target?.focus();
  },
  { flush: "sync" },
);

const hasEditableDraft = computed(
  () => entry.value === "date" || entry.value === "start" || Boolean(formView.value),
);

async function run(
  action: (client: HomeAssistant) => Promise<void>,
  loading = false,
  localFailure?: (message: CatalogFailure) => void,
) {
  const client = hass.value;
  if (!onlineContext.value || !client || running.value || (!loading && pending.value)) return;
  const token = loading ? Symbol() : undefined;
  if (token) refreshToken = token;
  running.value = true;
  refreshing.value = loading;
  refreshingShopping.value = reloadRequired.value || loading;
  const epoch = connectionEpoch;
  failure.value = undefined;
  reason.value = undefined;
  try {
    await action(client);
  } catch (error) {
    if (disposed || epoch !== connectionEpoch) return;
    const errorCode = wsErrorCode(error);
    if (id && errorCode === "batch_not_found") {
      leaveAfterMissing();
      return;
    }
    if (
      planningVolumes.value &&
      (errorCode === "planning_conflict" || errorCode === "water_plan_outdated")
    )
      reloadRequired.value = true;
    const message = await breweryWsError(client, error);
    if (disposed || epoch !== connectionEpoch) return;
    if (localFailure) localFailure(message);
    else failure.value = message;
    if (
      errorCode === "planning_conflict" ||
      errorCode === "milling_selection_outdated" ||
      errorCode === "water_plan_outdated" ||
      errorCode === "recipe_scale_outdated"
    ) {
      if (errorCode === "planning_conflict" || errorCode === "water_plan_outdated")
        reason.value = errorCode === "planning_conflict" ? "conflict" : "outdated";
      const preserveForm = hasEditableDraft.value;
      if (!preserveForm) entry.value = undefined;
      invalidateMineralization();
      try {
        await read(client, preserveForm);
        if (
          !disposed &&
          epoch === connectionEpoch &&
          preserveForm &&
          scaleRequired.value &&
          !failedScale.value
        )
          await previewScale();
      } catch (readError) {
        if (disposed || epoch !== connectionEpoch) return;
        reloadRequired.value = true;
        if (wsErrorCode(readError) === "batch_not_found") leaveAfterMissing();
      }
    }
  } finally {
    if (!token || token === refreshToken) {
      refreshToken = undefined;
      running.value = false;
      refreshing.value = false;
      refreshingShopping.value = false;
      if (refreshOnIdle && !disposed) {
        refreshOnIdle = false;
        void run(refresh, true);
      }
    }
  }
}

function retryReload() {
  void run(refresh, true);
}

async function refresh(client: HomeAssistant) {
  const epoch = connectionEpoch;
  const previous = batch.value;
  await read(client, true);
  if (disposed || epoch !== connectionEpoch) return;
  const acknowledged = Boolean(reconcileTechnology.value);
  reconcileTechnology.value?.();
  const changedBasis =
    previous &&
    (previous.revision !== batch.value?.revision ||
      previous.recipe_revision !== batch.value?.recipe_revision);
  if (changedBasis && !acknowledged && !technologyFailure.value) {
    const next = technologyIntents.value.keys().next().value;
    if (next) technologyFailure.value = { group: next, uncertain: true };
  }
  if (formView.value) {
    const changed =
      previous?.revision !== batch.value?.revision ||
      previous?.recipe_revision !== batch.value?.recipe_revision;
    if (changed) invalidateMineralization();
    if (interruptedScale || (changed && scaling.value))
      void previewScale(interruptedScale === "restore");
  }
}

watch(
  [onlineContext, () => hass.value?.connection],
  ([enabled, connection], _, onCleanup) => {
    if (!enabled) return;
    function disconnected() {
      connectionEpoch++;
      if (activeScale.value) {
        interruptedScale = activeScale.value;
        scaleRequest++;
        activeScale.value = undefined;
      }
      refreshOnIdle = false;
      reloadRequired.value = true;
      // Reads may finish after a replacement. A fresh read needn't wait for
      // an obsolete response, while a submitted mutation retains the barrier.
      if (refreshToken) {
        refreshToken = undefined;
        running.value = false;
        refreshing.value = false;
        refreshingShopping.value = false;
      }
    }
    function ready() {
      if (deletePending.value) return;
      if (refreshToken) return;
      reloadRequired.value = true;
      if (running.value) refreshOnIdle = true;
      else void run(refresh, true);
    }
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    onCleanup(() => {
      disconnected();
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
    if (!connection || connection.connected) {
      ready();
    } else disconnected();
  },
  { immediate: true, flush: "sync" },
);

function refreshAfterExport(error: unknown) {
  void run(() => Promise.reject(error), true);
}

function revision(current: Batch) {
  return { batch_id: current.batch.id, expected_revision: current.revision };
}

function date(values: FormValues, client: HomeAssistant) {
  const value = values.planned_at;
  const result =
    typeof value === "string" ? planningTimestamp(value, client.config?.time_zone) : undefined;
  if (!result) reason.value = "invalid_date";
  return result;
}

function waterVolumes(values: Partial<FormValues>) {
  const { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume } = values;
  if (
    typeof mash_water_volume === "number" &&
    typeof sparge_water_volume === "number" &&
    typeof sparge_water_reserve_volume === "number"
  ) {
    return { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume };
  }
}

const canRepeatCreate = computed(
  () =>
    !id &&
    Boolean(uncertainCreate.value && creationPlan.value && hass.value?.user) &&
    !reloadRequired.value &&
    !running.value &&
    !pending.value,
);

function repeatCreate() {
  if (!canRepeatCreate.value) return;
  void run(async (client) => {
    if (client.user && (await props.creation.repeat(client))) clearDraft();
  });
}

async function previewMineralization() {
  const request = mineralizationRequest.value;
  const client = hass.value;
  if (!request || !client || !canPreviewMineralization.value) return;
  invalidateMineralization();
  const generation = mineralizationGeneration;
  const epoch = connectionEpoch;
  const key = JSON.stringify(request);
  const current = () =>
    !disposed &&
    epoch === connectionEpoch &&
    generation === mineralizationGeneration &&
    canPreviewMineralization.value &&
    key === JSON.stringify(mineralizationRequest.value);
  mineralizationFailure.value = undefined;
  mineralizationPending.value = true;
  try {
    // HA attaches the message ID to the object it sends.
    const preview = await callBreweryWS(client, { ...request });
    if (!current()) return;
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

function createBatch(values: FormValues) {
  void run(async (client) => {
    const plan = creationPlan.value;
    if (!client.user || !plan || reloadRequired.value || uncertainCreate.value) return;
    const planned_at = date(values, client);
    const water = waterVolumes({ ...creationFields.value?.defaults, ...values });
    if (!planned_at || !water) return;
    const created = await props.creation.create(client, {
      recipe_id: props.recipeId,
      planned_at,
      ...water,
      expected_recipe_revision: plan.recipe_revision,
      grain_conditioning: 2,
      use_prechiller: false,
    });
    if (created) clearDraft();
  });
}

function submit(values: FormValues) {
  void run(async (client) => {
    if (!client.user || reloadRequired.value) return;
    const epoch = connectionEpoch;
    const current = batch.value;
    const scalingFields =
      scaling.value && planningVolumes.value
        ? {
            expected_recipe_revision: scaling.value.recipe_revision,
            ...(hasScaleField.value && values.scale_recipe === true
              ? { recipe_scale: scaling.value.recipe_scale }
              : {}),
          }
        : {};
    if (planningVolumes.value && scaleRequired.value && !scaling.value) return;
    const reviewed = planningVolumes.value ? currentQuote.value : undefined;
    if (planningVolumes.value && calculation.value && !reviewed) return;
    const acceptedFields = reviewed
      ? {
          mineralization: {
            calculation: reviewed.calculation,
            confirmation: reviewed.preview.confirmation,
          },
          expected_recipe_revision: reviewed.recipeRevision,
        }
      : planningVolumes.value && removeLegacySalts.value
        ? { mineralization: null }
        : {};
    if (current && entry.value === "date") {
      if (!dateForm.value) return;
      const planned_at = date(values, client);
      if (!planned_at) return;
      await callBreweryWS(client, {
        type: "brewery/batches/reschedule",
        ...revision(current),
        planned_at,
      });
    } else if (current && entry.value === "volumes") {
      if (technologyFailure.value?.group === "volumes" || props.technologyReview) return;
      const water = waterVolumes(values);
      if (!water) return;
      const clearConfirmed = props.drafts?.clearOnConfirmation(props.recipeId, current.batch.id);
      const mark = props.markTechnology;
      savingVolumes = true;
      mark?.(current.batch.id, "pending");
      try {
        await callBreweryWS(client, {
          type: "brewery/batches/set_water_volumes",
          ...revision(current),
          ...water,
          expected_recipe_revision: current.recipe_revision,
          ...scalingFields,
          ...acceptedFields,
        });
        clearConfirmed?.();
        mark?.(current.batch.id, "confirmed");
        if (!disposed) resetDraft();
      } catch (error) {
        const code = wsErrorCode(error);
        const uncertain =
          epoch !== connectionEpoch ||
          typeof code !== "string" ||
          !definiteWaterRejections.has(code);
        mark?.(current.batch.id, uncertain ? "uncertain" : "confirmed");
        if (!uncertain && code === "batch_started") {
          reloadRequired.value = true;
          refreshOnIdle = true;
          return;
        }
        if (uncertain) {
          if (!disposed) {
            technologyFailure.value = { group: "volumes", uncertain: true };
            reloadRequired.value = true;
          }
          return;
        }
        throw error;
      } finally {
        savingVolumes = false;
      }
    }
    if (planningVolumes.value) animateSection("volumes");
    entry.value = undefined;
    quote.value = undefined;
    if (!disposed && epoch === connectionEpoch) await read(client);
  });
}

function start(instruments: string[]) {
  const current = batch.value;
  if (!current || current.recipe_revision === undefined || reloadRequired.value || !canStart.value)
    return;
  const expected_recipe_revision = current.recipe_revision;
  let startedId: string | undefined;
  void run(async (client) => {
    const epoch = connectionEpoch;
    const result = await callBreweryWS(client, {
      type: "brewery/batches/start",
      ...revision(current),
      expected_recipe_revision,
      instruments,
    });
    if (disposed || epoch !== connectionEpoch) return;
    batchTimeZone.value = client.config?.time_zone ?? "UTC";
    batch.value = result;
    entry.value = undefined;
    startedId = result.batch.id;
  }).then(() => {
    if (startedId && !disposed) emit("openBrew", startedId, recipeName.value);
  });
}
watch(legacySaltContext, () => {
  if (formView.value && planningVolumes.value) restoreLegacySaltRemoval();
});

watch(hasTargets, (available) => {
  if (!planningVolumes.value || !formView.value) return;
  setMineralization(available ? mineralizationDraft() : undefined);
});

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
watch(
  [
    technologyIntents,
    technologyFailure,
    pending,
    running,
    reloadRequired,
    onlineContext,
    () => props.technologyReview,
  ],
  () => {
    void flushTechnology();
  },
);
watch(
  () => batch.value?.batch.recipe_scale ?? 1,
  () => {
    if (!technologyIntents.value.has("grain")) return;
    grainEdited.value = true;
    setTechnologyIntent("grain", undefined);
  },
  { flush: "sync" },
);
watch(technologyEditable, (editable) => {
  if (editable) return;
  for (const group of ["grain", "mash_ph", "cooling"] as const) {
    if (technologyFlight.value !== group) discardTechnology(group);
  }
  technologyIntents.value = new Map();
});
</script>

<template>
  <RecipeScreen
    :title="!id && creationPlan ? undefined : (recipeName ?? i18n.t('ui.planning.title'))"
    :pending="pending || refreshing"
    :initial-pending="running && !batch && !creationPlan"
    :scroll-ready="Boolean(batch || creationPlan)"
    :retain-content="Boolean(batch || creationPlan)"
    :requires="id ? ['expansion', 'dropdown'] : []"
    :block-actions="deletePending"
    :failure="deleteFailure ?? (reason && !failure?.message ? undefined : failure)"
    :can-back="canBack"
    :back-disabled="pending"
    @back="leavePlanning"
  >
    <template v-if="batch && recipeName" #heading>
      <RecipeHeading :glass="batch.glass" :color="savedRecipe?.beerjson.color_estimate"
        ><h2 ref="batchHeading" tabindex="-1">{{ recipeName }}</h2></RecipeHeading
      >
    </template>
    <ha-alert v-if="uncertain" alert-type="error" role="alert">
      {{ i18n.t("ui.deletion.uncertain") }}
    </ha-alert>
    <ha-alert v-if="dialog === 'error'" alert-type="error" role="alert">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>

    <p v-if="reason && !failure?.message" role="alert">{{ i18n.t(`ui.planning.${reason}`) }}</p>
    <ha-button
      v-if="showReloadRetry && !retryAfterContent"
      ref="reloadRetry"
      type="button"
      appearance="plain"
      @click="retryReload"
    >
      {{ i18n.t("ui.actions.retry") }}
    </ha-button>
    <template v-if="batch">
      <RecipeIngredients
        v-if="savedRecipe && hass"
        part="style"
        :recipe="savedRecipe.beerjson"
        :bjcp-style="batch.bjcp_style"
        :original-style-name="savedRecipe.beerjson.style?.name"
        :language="hass.language"
        :number-format="hass.locale?.number_format"
        :i18n="i18n"
      />
      <p v-else-if="batch.bjcp_style" class="batch-style">
        {{ bjcpStyleWithOriginal(i18n, batch.bjcp_style) }} · BJCP {{ batch.bjcp_style.code }}
      </p>
      <BatchCalendar
        :date="displayDate"
        :status="i18n.t(`ui.planning.batch_states.${batchState}`)"
        :unavailable="i18n.t('ui.states.no_data')"
        :hass="hass"
        :time-zone="batchTimeZone"
      />
      <ContextMessage
        v-if="batchState === 'planned' && batch.suggest_ice"
        severity="info"
        icon="mdi:snowflake"
        >{{ i18n.t("ui.planning.prepare_ice") }}</ContextMessage
      >
      <ha-tab-group
        ref="tablist"
        class="batch-tabs"
        role="group"
        :aria-label="i18n.t('batch.title')"
        :active="tab"
        @wa-tab-show="selectTab($event.detail.name)"
      >
        <ha-tab-group-tab
          v-for="item in tabs"
          :key="item"
          :id="`batch-tab-${item}`"
          slot="nav"
          :panel="item"
          :aria-controls="`batch-panel-${item}`"
        >
          {{ i18n.t(`ui.planning.tabs.${item}`) }}
        </ha-tab-group-tab>
      </ha-tab-group>
    </template>
    <RecipeHeading
      v-if="creationPlan"
      class="creation-heading"
      :glass="creationHeading?.glass"
      :color="creationHeading?.color_estimate"
    >
      <h2 ref="creationHeadingView" tabindex="-1">{{ creationPlan.recipe_name }}</h2>
      <div v-if="creationMetrics">{{ creationMetrics }}</div>
      <span v-if="creationHeading" class="visually-hidden">
        {{ colorDescription(creationHeading.color_estimate, formatter, i18n, "source") }}
      </span>
    </RecipeHeading>
    <template v-if="batch || !reloadRequired || creationFields || uncertainCreate">
      <div v-if="uncertainCreate">
        <p role="alert">{{ i18n.t("ui.planning.create_uncertain") }}</p>
        <ha-button
          v-if="hass?.user"
          type="button"
          appearance="filled"
          :disabled.prop="!canRepeatCreate"
          @click="repeatCreate"
        >
          {{ i18n.t("ui.planning.repeat_create") }}
        </ha-button>
      </div>
      <BreweryForm
        v-if="creationFields && hass?.user"
        v-show="!uncertainCreate"
        :key="creationFields.key"
        :definition="creationFields.definition"
        disable-invalid
        hide-date-marker
        :initial-draft="restored?.form ?? {}"
        :restore-focus="restored?.focus"
        :hass="hass"
        :i18n="i18n"
        :pending="pending"
        :confirm-disabled="reloadRequired || running || Boolean(uncertainCreate)"
        :confirm-label="i18n.t('ui.planning.create_batch')"
        @draft-change="saveDraft({ form: $event })"
        @draft-focus="saveDraftFocus"
        @confirm="createBatch"
        @cancel="cancelForm"
      />
      <div
        v-if="batch"
        v-show="tab === 'overview'"
        id="batch-panel-overview"
        ref="overview"
        role="tabpanel"
        aria-labelledby="batch-tab-overview"
        tabindex="0"
      >
        <RecipeIngredients
          v-if="savedRecipe && hass"
          part="targets"
          :recipe="savedRecipe.beerjson"
          :language="hass.language"
          :number-format="hass.locale?.number_format"
          :i18n="i18n"
        />
        <RecipeDiagnostics
          v-if="hass"
          :key="batch.batch.id"
          :diagnostics="batch.diagnostics"
          :language="hass.language"
          :number-format="hass.locale?.number_format"
          :i18n="i18n"
          @focused-panel-removed="restoreOverviewFocus"
        />
        <p v-if="!reloadRequired && batch.diagnostics === undefined" role="status">
          {{ i18n.t("recipe.diagnostics.unavailable") }}
        </p>
        <RecipeNotes
          v-if="savedRecipe"
          :key="batch.batch.id"
          :recipe="savedRecipe.beerjson"
          :original-text="
            (batch.batch.recipe_scale ?? ('recipe' in batch.batch.brew ? undefined : 1)) !== 1
          "
          :i18n="i18n"
        />
        <p v-for="{ label, date } in historicalDates" :key="label" class="historical-date">
          {{ i18n.t(label) }}:
          <time v-if="hass" :datetime="date">{{
            formatDateTime(date, hass, undefined, batchTimeZone)
          }}</time>
        </p>
        <BreweryForm
          v-if="entry === 'date' && dateForm && hass"
          :definition="dateForm"
          :hass="hass"
          :i18n="i18n"
          :pending="pending"
          :confirm-disabled="reloadRequired"
          @confirm="submit"
          @cancel="cancelForm"
        />
        <BatchPreparation
          v-if="mountedPreparationPlan"
          v-show="preparationPlan && !entry && hass?.user"
          ref="preparation"
          :batch-id="batch.batch.id"
          :session="preparationSession"
          :revision="mountedPreparationPlan.revision"
          :recipe-revision="mountedPreparationPlan.recipeRevision"
          :suggestions="mountedPreparationPlan.suggestions"
          :disabled="
            technologyBlocked() ||
            running ||
            shopping ||
            exportPending ||
            deletePending ||
            confirming ||
            reloadRequired ||
            Boolean(entry)
          "
          @sending="preparationPending = $event"
          @stale="reloadPreparation"
        />
        <template v-if="entry === 'start' && startDraft && batch.start_form && hass?.user">
          <ContextMessage
            v-if="grainOutdated"
            severity="warning"
            code="batch.messages.milling_selection_outdated"
          >
            {{ i18n.t("batch.messages.milling_selection_outdated") }}
          </ContextMessage>
          <StartBrewForm
            :definition="batch.start_form"
            :draft="startDraft"
            @draft="startDraft = $event"
            :hass="hass"
            :i18n="i18n"
            :pending="pending"
            :confirm-disabled="reloadRequired || !canStart"
            :confirm-description="startDescription"
            @confirm="start"
            @cancel="cancelForm"
          >
            <ContextMessage
              v-for="reason in startReasons"
              :key="reason"
              :code="reason"
              severity="warning"
              inline
              quiet
              :description="warningDescription(i18n, i18n.t(reason) ?? '')"
            >
              {{ i18n.t(reason) }}
            </ContextMessage>
          </StartBrewForm>
        </template>
        <RecipeExportActions
          ref="exporter"
          source="batch"
          :id="batch.batch.id"
          :start="exportStart"
          :creation="recipeCreation"
          :completed="batch.completed_brew"
          :disabled="
            running ||
            shopping ||
            preparationPending ||
            deletePending ||
            confirming ||
            reloadRequired
          "
          @scale-outdated="refreshAfterExport"
        >
          <template #actions="{ download, canCreate, openCreation, canOpen, openRecipe }">
            <div v-if="!entry || entry === 'volumes'" class="batch-actions">
              <ContextMessage
                v-if="grainOutdated && batchState === 'planned'"
                class="start-reasons"
                severity="warning"
                code="batch.messages.milling_selection_outdated"
              >
                {{ i18n.t("batch.messages.milling_selection_outdated") }}
              </ContextMessage>
              <ha-button
                v-if="technologyBlocked() || waterDirty"
                appearance="plain"
                class="start-reasons"
                @click="selectTab('technology')"
              >
                {{ i18n.t("ui.planning.technology_unconfirmed") }}
              </ha-button>
              <div
                v-if="
                  batchState === 'planned' && batch.start_form && hass?.user && startReasons.length
                "
                class="start-reasons"
              >
                <ContextMessage
                  v-for="reason in startReasons"
                  :key="reason"
                  :code="reason"
                  severity="warning"
                  inline
                  quiet
                  :description="warningDescription(i18n, i18n.t(reason) ?? '')"
                >
                  {{ i18n.t(reason) }}
                </ContextMessage>
              </div>
              <ha-button
                class="brewery-button-wrap brewery-button-wrap-roomy"
                v-if="batchState === 'completed'"
                appearance="filled"
                variant="brand"
                :disabled="pending || reloadRequired"
                :loading.prop="opening?.name === 'report'"
                @click="emit('openCompletedReport', batch.batch.id, recipeName)"
              >
                {{ i18n.t("brew.report.title") }}
              </ha-button>
              <ha-button
                class="brewery-button-wrap brewery-button-wrap-roomy"
                v-else-if="batchState === 'active'"
                appearance="filled"
                variant="brand"
                :disabled="pending || reloadRequired"
                :loading.prop="opening?.name === 'brew'"
                @click="emit('openBrew', batch.batch.id, recipeName)"
              >
                {{ i18n.t("brew.actions.open") }}
              </ha-button>
              <ha-button
                class="brewery-button-wrap brewery-button-wrap-roomy"
                v-else-if="batchState === 'planned' && batch.start_form && hass?.user"
                type="button"
                appearance="filled"
                variant="brand"
                :disabled.prop="pending || reloadRequired || !canStart"
                v-describe="startDescription"
                @click="openStart"
              >
                {{ i18n.t("ui.planning.start") }}
              </ha-button>
              <MoreActions
                v-if="!entry"
                :disabled="menuDisabled"
                :pending="exportPending"
                :immediate="
                  opening?.name === 'journal' ||
                  opening?.name === 'recipe' ||
                  (batchState === 'cancelled' && opening?.name === 'report')
                "
                delay-pending
                @select="
                  (action, trigger) =>
                    selectMoreAction(action, trigger, download, openCreation, openRecipe)
                "
              >
                <ha-dropdown-item
                  value="export"
                  :disabled="menuDisabled || running || exportPending"
                >
                  {{
                    i18n.t(
                      batch.completed_brew ? "ui.export.completed_batch" : "ui.export.batch_plan",
                    )
                  }}
                </ha-dropdown-item>
                <ha-dropdown-item v-if="canCreate" value="create" :disabled="menuDisabled">{{
                  i18n.t("ui.export.create")
                }}</ha-dropdown-item>
                <ha-dropdown-item v-if="canOpen" value="recipe" :disabled="menuDisabled">{{
                  i18n.t("ui.export.open_recipe")
                }}</ha-dropdown-item>
                <ha-dropdown-item v-if="dateForm" value="reschedule" :disabled="menuDisabled">{{
                  i18n.t("ui.planning.reschedule")
                }}</ha-dropdown-item>
                <ha-dropdown-item
                  v-if="batchState === 'cancelled'"
                  value="report"
                  :disabled="menuDisabled"
                  >{{ i18n.t("brew.report.title") }}</ha-dropdown-item
                >
                <ha-dropdown-item
                  v-if="batchState !== 'planned'"
                  value="journal"
                  :disabled="menuDisabled"
                  >{{ i18n.t("brew.actions.open_journal") }}</ha-dropdown-item
                >
                <template v-if="canDelete && hass?.user?.is_admin" #danger>
                  <ha-dropdown-item
                    value="delete"
                    variant="danger"
                    :disabled="menuDisabled || dialog !== 'ready'"
                  >
                    <ha-icon slot="icon" icon="mdi:delete" aria-hidden="true" />
                    {{ i18n.t("ui.deletion.batch") }}
                  </ha-dropdown-item>
                </template>
              </MoreActions>
            </div>
          </template>
        </RecipeExportActions>
      </div>
      <div
        v-if="batch"
        v-show="tab === 'technology'"
        :id="id ? 'batch-panel-technology' : undefined"
        :role="id ? 'tabpanel' : undefined"
        :aria-labelledby="id ? 'batch-tab-technology' : undefined"
        :tabindex="id ? 0 : undefined"
      >
        <section v-if="batch.edit_form || displayVolumes || hasTargets">
          <ExpandableSection
            swap
            :open="Boolean(form && hass?.user)"
            :animate="animationIntent === 'volumes'"
          >
            <div v-if="id" class="editor-heading">
              <h3>{{ i18n.t("ui.planning.water_preparation") }}</h3>
              <ha-icon-button
                v-if="batch?.edit_form && !planningVolumes && hass?.user"
                ref="waterEditTrigger"
                :path="pencilIcon"
                :label="waterEditLabel"
                :title="waterEditLabel"
                :disabled.prop="pending || reloadRequired || Boolean(entry)"
                class="edit-trigger"
                :class="{ 'inactive-edit-trigger': entry }"
                @click="editVolumes"
              />
              <ha-icon-button
                v-if="form && hass?.user"
                :path="restoreIcon"
                :label="i18n.t('ui.planning.restore_original_volumes')"
                :title="i18n.t('ui.planning.restore_original_volumes')"
                :disabled.prop="pending || reloadRequired"
                @click="restoreWaterVolumes"
              />
            </div>
            <p v-if="batch && entry !== 'volumes' && savedWater" class="water-total">
              {{ i18n.t("ui.planning.water_total") }}
              <strong>{{ liters(totalWater(savedWater)) }}</strong>
            </p>
            <div
              v-if="waterSegments && entry !== 'volumes'"
              class="water-proportions"
              aria-hidden="true"
            >
              <span
                v-for="(volume, index) in waterSegments"
                :key="index"
                :style="{ flexGrow: volume }"
              />
            </div>
            <dl v-if="entry !== 'volumes'" class="water-volumes">
              <div v-for="(name, index) in volumes" :key="name">
                <dt>
                  <span v-if="waterSegments" aria-hidden="true" />
                  {{ i18n.t(waterVolumeLabels[index]) }}
                </dt>
                <dd>
                  {{
                    batch.edit_form
                      ? typeof batch.edit_form.data[name] === "number"
                        ? formatter.quantity(
                            { value: batch.edit_form.data[name], unit: "l" },
                            "waterPlan",
                          )
                        : i18n.t("ui.planning.unknown")
                      : displayVolumes?.[name]
                        ? formatter.quantity(displayVolumes[name].volume, "waterPlan")
                        : i18n.t("ui.planning.unknown")
                  }}
                </dd>
              </div>
            </dl>
            <dl v-if="batch && entry !== 'volumes'" class="water-metrics">
              <div>
                <dt>{{ i18n.t("ui.planning.water_ratio") }}</dt>
                <dd>{{ ratio(mashRatio(savedWater, savedRecipe)) }}</dd>
              </div>
              <div>
                <dt>{{ i18n.t("ui.planning.water_scale") }}</dt>
                <dd>{{ scaleLabel(batch.batch.recipe_scale ?? 1) }}</dd>
              </div>
            </dl>
            <ContextMessage v-if="batch?.scaling_outdated" severity="warning">
              {{ i18n.t("ui.planning.scaling_outdated") }}
            </ContextMessage>
            <ContextMessage
              v-if="status && entry !== 'volumes'"
              :severity="
                status === 'outdated' || status === 'volumes_required' ? 'warning' : 'info'
              "
            >
              {{
                status === "required" || status === "manual"
                  ? i18n.t("ui.planning.mineralization_not_calculated")
                  : i18n.t(`ui.planning.status.${status}`)
              }}
            </ContextMessage>
            <BreweryForm
              v-if="form && hass?.user"
              ref="formView"
              :format-number="waterNumber"
              :aria-busy="scaleWaiting"
              :key="entry ?? 'create'"
              :definition="form"
              :initial-draft="drafts ? (restored?.form ?? {}) : undefined"
              :restore-focus="restored?.focus"
              @draft-change="saveDraft({ form: $event })"
              @draft-focus="saveDraftFocus"
              :hass="hass"
              :i18n="i18n"
              :pending="pending || Boolean(uncertainCreate)"
              :confirm-label="i18n.t('ui.planning.save_water_preparation')"
              :cancel-label="i18n.t('ui.planning.cancel_water_changes')"
              stacked-actions
              :confirm-disabled="
                (technologyFailure?.group === 'volumes' && technologyFailure.uncertain) ||
                reloadRequired ||
                running ||
                (scaleRequired && !scaling) ||
                (calculation && !currentQuote)
              "
              @change="changePlanningForm"
              @number-text-change="changeVolumeText"
              @confirm="submit"
              @cancel="cancelForm"
            >
              <template #before-field="{ fieldName }">
                <div
                  v-if="fieldName === volumes[0] && unavailableScale"
                  ref="scaleUnavailableView"
                  class="scale-unavailable"
                  role="group"
                  :aria-label="i18n.t('ui.planning.scale_recipe')"
                  :aria-describedby="scaleUnavailableReason ? scaleReasonId : undefined"
                >
                  <ha-selector
                    v-if="scaleControlState('selector') === 'ready'"
                    :hass.prop="hass"
                    name=""
                    :selector.prop="{ boolean: {} }"
                    :required.prop="false"
                    :value.prop="false"
                    :label.prop="i18n.t('ui.planning.scale_recipe')"
                    :disabled.prop="true"
                  />
                  <span v-else>{{ i18n.t("ui.planning.scale_recipe") }}</span>
                  <small v-if="scaleUnavailableReason" :id="scaleReasonId">
                    {{ i18n.t(scaleUnavailableReason) }}
                  </small>
                </div>
              </template>
              <template #before-actions>
                <div class="planning-group water-editor">
                  <p v-if="scaleError && !scaleWaiting" role="alert">
                    {{ scaleError.message ?? i18n.t("ui.planning.scaling_error") }}
                  </p>
                  <ha-button
                    v-if="failedScale === 'preview' && scaleError"
                    type="button"
                    appearance="plain"
                    :disabled="pending || reloadRequired"
                    @click="previewScale()"
                  >
                    {{ i18n.t("ui.actions.retry") }}
                  </ha-button>

                  <dl class="water-metrics">
                    <div>
                      <dt>{{ i18n.t("ui.planning.water_total") }}</dt>
                      <dd>{{ liters(draftTotal) }}</dd>
                    </div>
                    <div>
                      <dt>{{ i18n.t("ui.planning.water_ratio") }}</dt>
                      <dd>{{ ratio(draftRatio) }}</dd>
                    </div>
                    <div>
                      <dt>{{ i18n.t("ui.planning.batch_volume") }}</dt>
                      <dd v-if="originalPreview && effectivePreview">
                        {{ formatter.quantity(originalPreview.beerjson.batch_size, "waterPlan") }} →
                        {{ formatter.quantity(effectivePreview.beerjson.batch_size, "waterPlan") }}
                      </dd>
                      <dd v-else>—</dd>
                    </div>
                    <div>
                      <dt>{{ i18n.t("ui.planning.water_scale") }}</dt>
                      <dd>
                        {{ scaleLabel(scaling?.recipe_scale ?? (!scaleRequired ? 1 : undefined)) }}
                      </dd>
                    </div>
                  </dl>
                  <ha-expansion-panel
                    v-if="originalPreview && effectivePreview"
                    :header="i18n.t('ui.planning.recipe_comparison')"
                  >
                    <IngredientTable
                      :recipe="originalPreview.beerjson"
                      :comparison="effectivePreview.beerjson"
                      :language="hass.language"
                      :number-format="hass.locale?.number_format"
                      :i18n="i18n"
                    />
                  </ha-expansion-panel>
                  <section class="mineralization">
                    <ExpandableSection
                      swap
                      :open="Boolean(mineralization)"
                      :animate="animationIntent === 'mineralization'"
                    >
                      <div class="editor-heading">
                        <h4 ref="mineralizationHeading" tabindex="-1">
                          {{ i18n.t("ui.planning.mineralization") }}
                        </h4>
                        <ha-icon-button
                          v-if="mineralization"
                          :path="closeIcon"
                          :label="i18n.t('ui.planning.cancel_mineralization')"
                          :title="i18n.t('ui.planning.cancel_mineralization')"
                          :disabled.prop="pending || Boolean(uncertainCreate)"
                          @click="toggleMineralization"
                        />
                      </div>
                      <ContextMessage v-if="!hasTargets && !legacySalts" severity="info">
                        {{ i18n.t("ui.planning.no_water_target") }}
                      </ContextMessage>
                      <template v-if="legacySalts">
                        <WaterSaltTable :doses="savedDoses" :volumes="vesselVolumes(savedWater)" />
                        <ContextMessage v-if="removeLegacySalts" severity="warning">
                          {{ i18n.t("ui.planning.remove_salts_on_save") }}
                        </ContextMessage>
                        <ha-button
                          class="brewery-button-wrap"
                          type="button"
                          appearance="plain"
                          :disabled.prop="pending || reloadRequired"
                          @click="chooseLegacySaltRemoval(!removeLegacySalts)"
                        >
                          {{
                            i18n.t(
                              removeLegacySalts ? "ui.actions.cancel" : "ui.planning.remove_salts",
                            )
                          }}
                        </ha-button>
                      </template>
                      <ContextMessage
                        v-if="
                          hasTargets &&
                          (!mineralization ||
                            (savedWaterStatus === 'outdated' &&
                              !(mineralizationStale && !currentQuote)))
                        "
                        :severity="
                          savedWaterStatus === 'outdated' || savedWaterStatus === 'required'
                            ? 'warning'
                            : 'info'
                        "
                      >
                        {{ i18n.t(`ui.planning.status.${savedWaterStatus}`) }}
                      </ContextMessage>
                      <template v-if="hasTargets && mineralization">
                        <WaterTargets v-if="hasTargets" :targets="targets" inline />
                        <MineralizationFields
                          :model-value="mineralization"
                          :disabled="pending || reloadRequired || Boolean(uncertainCreate)"
                          @update:model-value="setMineralization"
                        />
                        <ContextMessage
                          v-if="mineralizationStale && !currentQuote"
                          severity="warning"
                        >
                          {{ i18n.t("ui.planning.preview_outdated") }}
                        </ContextMessage>
                        <ContextMessage v-if="mineralizationFailure" severity="error">
                          {{
                            mineralizationFailure.message ??
                            i18n.t("ui.planning.mineralization_error")
                          }}
                        </ContextMessage>
                        <ha-button
                          class="brewery-button-wrap"
                          v-if="mineralizationFailure && canPreviewMineralization"
                          type="button"
                          appearance="outlined"
                          :disabled.prop="pending || mineralizationPending"
                          @click="previewMineralization"
                        >
                          {{ i18n.t("ui.actions.retry") }}
                        </ha-button>
                        <p
                          v-if="mineralizationPending"
                          class="mineralization-progress"
                          role="status"
                        >
                          <ha-spinner aria-hidden="true" />
                          {{ i18n.t("ui.states.loading") }}
                        </p>
                        <template v-if="replacesSalts">
                          <ContextMessage severity="warning">
                            {{ i18n.t("ui.planning.replace_salts_on_save") }}
                          </ContextMessage>
                          <WaterSaltTable
                            :doses="savedDoses"
                            :volumes="vesselVolumes(savedWater)"
                          />
                        </template>
                        <WaterPlanDetails
                          live-preview
                          :animate-preview="animationIntent === 'quote'"
                          :preview="currentQuote?.preview"
                          :targets="targets"
                          :volumes="vesselVolumes(waterVolumes(scaledDraft))"
                        />
                      </template>
                      <ha-button
                        class="brewery-button-wrap"
                        v-if="hasTargets && !mineralization"
                        ref="mineralizationTrigger"
                        type="button"
                        appearance="plain"
                        :disabled.prop="pending || reloadRequired || Boolean(uncertainCreate)"
                        @click="toggleMineralization"
                      >
                        {{ i18n.t("ui.planning.edit_mineralization") }}
                      </ha-button>
                    </ExpandableSection>
                  </section>
                </div>
              </template>
              <template #action-note>
                <small v-if="waterDirty" class="water-dirty">
                  {{ i18n.t("ui.planning.unsaved_water_changes") }}
                </small>
              </template>
            </BreweryForm>
            <WaterTargets v-if="batch && hasTargets && !(form && hass?.user)" :targets="targets" />
            <WaterPlanDetails
              v-if="
                entry !== 'volumes' &&
                displayVolumes?.salt_additions &&
                (status === 'accepted' || legacySalts || !batch?.edit_form)
              "
              :plan="displayVolumes"
              :targets="targets"
              :volumes="vesselVolumes(savedWater)"
            />
          </ExpandableSection>
          <TechnologySaveStatus
            v-if="technologyEditable && technologyFailure?.group === 'volumes'"
            :saving="false"
            failure="uncertain"
            :disabled="pending"
            @retry="retryTechnology"
          />
        </section>
        <section
          v-if="batch?.edit_form || batch?.grain_snapshot"
          :aria-label="i18n.t('ui.planning.grain_preparation')"
        >
          <h3 ref="grainHeading" tabindex="-1" class="grain-heading">
            {{ i18n.t("ui.planning.grain_preparation") }}
            <span v-if="grainSaving" role="status" :aria-label="i18n.t('ui.states.loading')"
              ><ha-spinner aria-hidden="true"
            /></span>
          </h3>
          <p v-if="grainOutdated" role="alert">
            {{ i18n.t("batch.messages.milling_selection_outdated") }}
          </p>
          <GrainPlan
            v-if="
              'recipe_id' in batch.batch.brew &&
              grainRecipeRevision !== undefined &&
              !batch.scaling_outdated
            "
            :key="`${batch.batch.brew.recipe_id}:${grainRecipeRevision}:${technologyEditable}:${grainEditorVersion}`"
            :recipe-id="batch.batch.brew.recipe_id"
            :recipe-revision="grainRecipeRevision"
            :scale="batch.batch.recipe_scale ?? 1"
            :saved="savedGrain"
            :editing="technologyEditable"
            :autosave="technologyEditable"
            :disabled="reloadRequired"
            @draft-change="editGrainDraft"
            @conditioning-active="grainFinishing = $event"
            @change="changeGrain"
            @reload="run(read)"
          >
            <template #discard>
              <ha-button
                v-if="grainEdited && !technologyFlight"
                appearance="plain"
                @click="discardTechnology('grain')"
              >
                {{ i18n.t("ui.actions.cancel") }}
              </ha-button>
            </template>
          </GrainPlan>
          <GrainPlan
            v-else-if="batch.grain_snapshot"
            :snapshot="batch.grain_snapshot"
            :saved="savedGrain"
          />
          <TechnologySaveStatus
            v-if="technologyEditable"
            :saving="false"
            :failure="
              technologyFailure?.group === 'grain'
                ? technologyFailure?.uncertain || technologyReview
                  ? 'uncertain'
                  : 'rejected'
                : undefined
            "
            :disabled="pending"
            @retry="retryTechnology"
            @discard="discardTechnology('grain')"
          />
        </section>
        <section
          v-if="batch"
          :aria-label="i18n.t('ui.planning.mash_ph_target')"
          @focusout="leaveMashPh"
          @keydown.enter="completeMashPhOnEnter"
        >
          <div class="editor-heading">
            <h3>{{ i18n.t("ui.planning.mash_ph_target") }}</h3>
            <ha-icon-button
              v-if="technologyEditable && mashPhForm"
              :path="restoreIcon"
              :label="restoreMashPhLabel"
              :title="restoreMashPhLabel"
              :disabled.prop="!canRestoreMashPh"
              @pointerdown.prevent
              @click="restoreMashPh"
            />
          </div>
          <BreweryForm
            v-if="technologyEditable && mashPhForm && hass"
            :key="phEditorVersion"
            ref="mashPhFormView"
            inline
            short-pair
            :pair-error="phOrderError"
            :definition="mashPhForm"
            :format-number="phInputNumber"
            :hass="hass"
            :i18n="i18n"
            @change="changeMashPh"
            @number-text-change="changeMashPh"
            @confirm="saveMashPh"
          >
            <template #before-actions>
              <MashPhReference collapsible :points="authorMashPh" :number="phNumber" />
            </template>
          </BreweryForm>
          <p v-else>
            {{
              savedMashPh
                ? `${phNumber(savedMashPh.lower)}–${phNumber(savedMashPh.upper)}`
                : i18n.t("ui.planning.unknown")
            }}
          </p>
          <ha-button
            v-if="mashPhDraft && invalidMashPh && !technologyFlight"
            appearance="plain"
            @click="discardTechnology('mash_ph')"
          >
            {{ i18n.t("ui.actions.cancel") }}
          </ha-button>
          <TechnologySaveStatus
            v-if="technologyEditable"
            :saving="technologySaving && technologyFlight === 'mash_ph'"
            :failure="
              technologyFailure?.group === 'mash_ph'
                ? technologyFailure?.uncertain || technologyReview
                  ? 'uncertain'
                  : 'rejected'
                : undefined
            "
            :disabled="pending"
            @retry="retryTechnology"
            @discard="discardTechnology('mash_ph')"
          />
        </section>
        <section v-if="batch" :aria-label="i18n.t('ui.planning.cooling')">
          <h3>{{ i18n.t("ui.planning.cooling") }}</h3>
          <BreweryForm
            v-if="technologyEditable && coolingForm && hass"
            :key="coolingEditorVersion"
            ref="coolingFormView"
            inline
            :definition="coolingForm"
            :hass="hass"
            :i18n="i18n"
            @change="changeCooling"
          />
          <ul v-else class="cooling-values">
            <li>
              {{ i18n.t("batch.fields.chiller_type") }}:
              {{
                savedCooling?.chiller_type
                  ? i18n.t(`batch.chiller_types.${savedCooling.chiller_type}.title`)
                  : i18n.t("ui.planning.chiller_unspecified")
              }}
            </li>
            <li>{{ i18n.t("batch.fields.use_prechiller") }}: {{ prechillerSummary }}</li>
          </ul>
          <TechnologySaveStatus
            v-if="technologyEditable"
            :saving="technologySaving && technologyFlight === 'cooling'"
            :failure="
              technologyFailure?.group === 'cooling' || (!technologyFailure && technologyReview)
                ? technologyFailure?.uncertain || technologyReview
                  ? 'uncertain'
                  : 'rejected'
                : undefined
            "
            :disabled="pending"
            @retry="retryTechnology"
            @discard="discardTechnology('cooling')"
          />
        </section>
        <TechnologySaveStatus
          v-if="!technologyEditable && technologyReview && hass?.user"
          :saving="false"
          failure="uncertain"
          :disabled="pending"
          @retry="retryTechnology"
        />
      </div>
      <div
        v-if="batch"
        v-show="tab === 'ingredients'"
        id="batch-panel-ingredients"
        role="tabpanel"
        aria-labelledby="batch-tab-ingredients"
        tabindex="0"
      >
        <template v-if="savedRecipe && hass">
          <IngredientTable
            :recipe="savedRecipe.beerjson"
            :scaled="(batch.batch.recipe_scale ?? 1) !== 1"
            :language="hass.language"
            :number-format="hass.locale?.number_format"
            :i18n="i18n"
          />
          <WaterSaltTable v-if="savedDoses.length" :doses="savedDoses" />
          <RecipeShopping
            :recipe="savedRecipe.beerjson"
            v-model:draft="shoppingDraft"
            :source-id="`batch:${batch.batch.id}:${savedRecipe.id}`"
            :stale="reloadRequired || refreshingShopping || hass.connection?.connected === false"
            :disabled="
              (running && !refreshingShopping) ||
              preparationPending ||
              exportPending ||
              deletePending ||
              confirming ||
              Boolean(entry)
            "
          />
        </template>
        <p v-else-if="batch.scaling_outdated" role="alert">
          {{ i18n.t("ui.planning.scaling_outdated") }}
        </p>
      </div>
    </template>
    <template #after-status>
      <ha-button
        v-if="showReloadRetry && retryAfterContent"
        ref="reloadRetry"
        type="button"
        appearance="plain"
        @click="retryReload"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.recipe-heading.creation-heading {
  align-items: flex-start;
  margin-block-end: var(--ha-space-4, 16px);
  color: var(--secondary-text-color);
}
.creation-heading h2 {
  color: var(--primary-text-color);
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}

.batch-tabs {
  margin-block: var(--ha-space-3, 12px);
}
.batch-actions {
  display: grid;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
}

.planning-group {
  grid-column: 1 / -1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.editor-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  --ha-icon-button-size: 44px;
}
.editor-heading ha-icon-button {
  flex-shrink: 0;
}
/* Keep neighboring groups in place while another editor owns the actions. */
.edit-trigger {
  display: flex;
  width: fit-content;
  max-width: 100%;
  margin-inline-start: auto;
}
.inactive-edit-trigger {
  visibility: hidden;
}
.water-editor {
  flex: 0 0 100%;
}

.water-proportions {
  display: flex;
  block-size: var(--ha-space-2, 8px);
  border-radius: var(--ha-border-radius-sm, 4px);
  overflow: hidden;
}
.water-proportions > span:first-child {
  background: var(--primary-color);
}
.water-proportions > span:nth-child(2) {
  background: var(--primary-color);
  opacity: 0.65;
}
.water-proportions > span:last-child {
  background: var(--primary-color);
  opacity: 0.35;
}
.water-volumes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-2, 8px);
}
.water-volumes dt {
  color: var(--secondary-text-color);
  overflow-wrap: anywhere;
}
.water-volumes dd {
  margin-inline-start: 0;
  overflow-wrap: anywhere;
}
.water-volumes dt span {
  display: inline-block;
  inline-size: var(--ha-space-2, 8px);
  block-size: var(--ha-space-2, 8px);
  border-radius: 50%;
  background: var(--primary-color);
}
.water-volumes > :nth-child(2) dt span {
  opacity: 0.65;
}
.water-volumes > :last-child dt span {
  opacity: 0.35;
}
#batch-panel-technology > section + section {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: var(--ha-space-4, 16px);
}
.grain-heading {
  position: relative;
  padding-inline-end: calc(2 * var(--ha-space-4, 16px));
}
.grain-heading [role="status"] {
  position: absolute;
  inset-inline-end: 0;
  inset-block-start: 0;
}
.water-metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
}
.water-metrics dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.water-metrics dt {
  color: var(--secondary-text-color, inherit);
}
.water-total,
.water-metrics {
  overflow-wrap: anywhere;
}
.start-reasons {
  grid-column: 1 / -1;
  min-width: 0;
}
.scale-unavailable {
  display: grid;
  gap: var(--ha-space-1, 4px);
  margin-block-end: calc(var(--ha-space-5, 20px) / 2);
}
.scale-unavailable small,
.water-dirty {
  color: var(--secondary-text-color, inherit);
}
.mineralization {
  margin-block-start: var(--ha-space-3, 12px);
  border-block-start: 1px solid var(--divider-color);
}
.mineralization h4 {
  margin-block: var(--ha-space-2, 8px);
}
.mineralization-progress ha-spinner {
  vertical-align: middle;
}

.batch-style {
  margin-block-start: 0;
}
.historical-date,
.batch-style,
.cooling-values {
  overflow-wrap: anywhere;
}
.cooling-values {
  list-style: none;
  padding: 0;
}
</style>
