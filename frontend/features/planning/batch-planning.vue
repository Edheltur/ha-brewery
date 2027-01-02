<script setup lang="ts">
import TechnologyHeadingIcon from "./technology/technology-heading-icon.vue";
import BreweryEmptyState from "../../shared/components/brewery-empty-state.vue";
import RecipeHeading from "../recipe/recipe-heading.vue";
import "../../shared/ha/ha-tabs.css";
import { warningDescription } from "../brew/brew-display";
import type { CardDeletion, RecipeCreation } from "../catalog/write-operations";
import {
  computed,
  nextTick,
  onMounted,
  onScopeDispose,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import { useBatchSession, type InitialRead } from "./session/use-batch-session";
import { useBatchCreation } from "./creation/use-batch-creation";
import { useGrainEditor } from "./technology/grain/use-grain-editor";
import { coolingNames, useCoolingEditor } from "./technology/cooling/use-cooling-editor";
import { mashPhNames, useMashPhEditor } from "./technology/mash-ph/use-mash-ph-editor";
import { definiteWaterRejections, useTechnologyWrites } from "./technology/use-technology-writes";
import { useWaterPlanning } from "./technology/water/use-water-planning";
import { isTerminalStage } from "./overview/batch-calendar";
import { useBatchOverview, type ExportLease } from "./overview/use-batch-overview";
import BatchActionRow from "./batch-action-row.vue";
import MoreActions from "../../shared/components/more-actions.vue";
import { vDescribe } from "../../shared/ha/ha-button-description";
import BatchOverviewActions from "./overview/batch-overview-actions.vue";
import BatchOverview from "./overview/batch-overview.vue";
import FermentationOutlet from "../fermentation/fermentation-outlet.vue";
import type { FermentationData } from "../fermentation/fermentation-data";
import { fermentationPortions } from "../fermentation/fermentation-portions";
import BatchCarbonation from "./carbonation/batch-carbonation.vue";
import BatchCreationForm from "./creation/batch-creation-form.vue";
import type { HopWriteReceipt, HopWriteRef } from "./technology/hops/hop-write-receipt";
import BatchHopPlan from "./technology/hops/batch-hop-plan.vue";
import BatchTechnology from "./technology/batch-technology.vue";
import { useWaterVolumeEditor } from "./technology/water/use-water-volume-editor";
import BatchWaterPlan from "./technology/water/batch-water-plan.vue";
import BatchIngredients from "./batch-ingredients.vue";
import BatchBrewHeading from "./batch-brew-heading.vue";
import { pencilIcon } from "../../shared/components/pencil-icon";
import { translateBjcpStyle } from "../../shared/localization/localization";
import type { PlanningDraft, PlanningDrafts } from "./session/planning-draft";

import { recipeMetrics, colorDescription } from "../recipe/recipe-heading";

import DecimalInput from "../../shared/forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../../shared/forms/form-values";
import { useHaComponents } from "../../shared/ha/ha-components";
import BreweryForm from "../../shared/forms/brewery-form.vue";
import { formControl } from "../../shared/forms/field-control";
import { useBatchStart } from "./start/use-batch-start";
import StartBrewForm from "./start/start-brew-form.vue";
import type { StartBrewDraft, StartBrewSession } from "./start/start-brew-draft";
import type { FormDefinition, FormValues } from "../../shared/forms/models.jsonschema";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "../../websocket/home-assistant";
import type { Commands } from "../../websocket/models.jsonschema";
import ContextMessage from "../../shared/components/context-message.vue";
import { planningTimestamp } from "./planning-date";
import { batchTabs as tabs, type BatchTab } from "./batch-tabs";
import type { BatchCreation } from "./creation/batch-creation";
import BatchPreparation from "./overview/batch-preparation.vue";
import type { PreparationSession } from "./overview/preparation-draft";
import { createShoppingDraft, type ShoppingSession } from "../recipe/shopping-draft";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

type Batch = Commands["brewery/batches/get"]["result"];

import type { CarbonationNavigation } from "./carbonation/carbonation-navigation";

const props = defineProps<{
  recipeId: string;
  fermentationData: FermentationData;
  carbonationNavigation?: CarbonationNavigation;
  initialRead?: InitialRead;
  batchId?: string;
  technologyReview?: boolean;
  markTechnology?: (batchId: string, state: "pending" | "confirmed" | "uncertain") => void;
  tab?: BatchTab;
  exportLease?: ExportLease;
  canBack: boolean;
  deletion: CardDeletion;
  creation: BatchCreation;
  recipeCreation?: RecipeCreation;
  drafts?: PlanningDrafts;
  shoppingSession?: ShoppingSession;
  preparationSession?: PreparationSession;
  startSession?: StartBrewSession;
  hopWrites?: Map<string, HopWriteRef>;
}>();
const emit = defineEmits<{
  openBrew: [batchId: string, recipeName?: string];
  openJournal: [batchId: string];
  openCompletedReport: [batchId: string, recipeName: string | undefined];
  back: [];
  tab: [tab: BatchTab];
  catalog: [uncertain?: boolean];
}>();
const { opening, hass, i18n, onlineContext, attached, language, numberFormat } =
  useRecipeScreenUi();
const id = props.batchId;
const hopWrite = (id ? props.hopWrites?.get(id) : undefined) ?? shallowRef<HopWriteReceipt>();
if (id && props.hopWrites) {
  watch(
    hopWrite,
    (receipt) => {
      if (receipt) props.hopWrites?.set(id, hopWrite);
      else if (props.hopWrites?.get(id) === hopWrite) props.hopWrites.delete(id);
    },
    { flush: "sync" },
  );
}

const hopWriteRef = { receipt: hopWrite };
let previousCreationKey: string | undefined;
const session = useBatchSession({
  id,
  recipeId: props.recipeId,
  seededRead: props.initialRead,
  hass,
  onlineContext,
  pending: () => pending.value,
  deletionPending: () => deletePending.value,
  editingVolumes: () => planningVolumes.value,
  leaveAfterMissing: () => leaveAfterMissing(),
  keepReloadRequired: () => Boolean(hopWrite.value),
  acceptBatchRead: (result, client) => hopEditor.value?.acceptBatchRead(result, client) ?? true,
  afterBatchRead(result) {
    if (dateReadback.value) {
      const expected = dateReadback.value;
      dateReadback.value = undefined;
      if (
        entry.value === "date" &&
        Date.parse(result.batch.brew.planned_at) === Date.parse(expected)
      )
        closeDate();
    }
    if (entry.value === "volumes" && !result.edit_form) {
      clearDraft();
      entry.value = undefined;
    }
    if (!result.start_form || !result.edit_form) invalidateStart();
  },
  beforeCreationRead() {
    previousCreationKey = creationFields.value?.key;
  },
  afterCreationRead() {
    const fields = creationFields.value;
    if (fields && fields.key !== previousCreationKey) {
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
  },
  beforeConflictRead() {
    const preserveForm = hasEditableDraft.value;
    if (!preserveForm) entry.value = undefined;
    invalidateMineralization();
    return preserveForm;
  },
  afterConflictRead() {
    if (scaleRequired.value && !failedScale.value) return previewScale();
  },
  afterRefresh(previous) {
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
      if (scalePreview.interrupted || (changed && scaling.value))
        void previewScale(scalePreview.interrupted === "restore");
    }
  },
  onDisconnect() {
    scalePreview.interrupt();
  },
});
const {
  batch,
  batchTimeZone,
  creationPlan,
  running,
  refreshing,
  refreshingShopping,
  reloadRequired,
  failure,
  reason,
  read,
  run,
  retryReload,
  connect,
} = session;
const { attempt, uncertainCreate, creationFields, canRepeatCreate, repeatCreate, createBatch } =
  useBatchCreation({
    id,
    recipeId: props.recipeId,
    creation: props.creation,
    creationPlan,
    hass,
    reloadRequired,
    running,
    pending: () => pending.value,
    date,
    run,
    clearDraft,
  });
const restored = shallowRef(hass.value?.user ? props.drafts?.read(props.recipeId, id) : undefined);
let draft: PlanningDraft | undefined = restored.value;
let savingVolumes = false;
let waterDraftGeneration = 0;
const startDraft = props.startSession?.draft ?? shallowRef<StartBrewDraft>();
const resumeStart = id && startDraft.value?.batchId === id && Boolean(hass.value?.user);

function chooseRecipeHops(event: Event) {
  const draft = startDraft.value;
  if (draft && !pending.value && !reloadRequired.value) {
    startDraft.value = {
      ...draft,
      useRecipeHops: (event.currentTarget as HTMLInputElement).checked,
    };
  }
}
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

function saveDraft(update: Partial<PlanningDraft>, source?: "derived") {
  if (session.disposed || savingVolumes || !hass.value?.user || (id && entry.value !== "volumes"))
    return;
  const derived = source === "derived" || scalePreview.applying;
  if (!derived) markWaterDraftEdited();
  draft = { ...draft, ...update };
  props.drafts?.save(props.recipeId, id, draft, derived ? "derived" : undefined);
}
function saveDraftFocus(focus?: string) {
  saveDraft({ focus }, "derived");
  if (restored.value?.focus) restored.value = { ...restored.value, focus: undefined };
}
function markWaterDraftEdited() {
  waterDraftGeneration++;
}
function resetDraft() {
  markWaterDraftEdited();
  draft = undefined;
  restored.value = undefined;
}
function clearDraft() {
  resetDraft();
  props.drafts?.save(props.recipeId, id);
}
function editVolumes() {
  if (dateBlocksTechnology.value || entry.value || pending.value || reloadRequired.value) return;
  animateSection("volumes");
  entry.value = "volumes";
  saveDraft({});
}
const grainHeading = shallowRef<HTMLElement>();
function grainHeadingElement(element: HTMLElement | null) {
  grainHeading.value = element ?? undefined;
}
const grainEditor = useGrainEditor(
  batch,
  (command) => setTechnologyIntent("grain", command),
  () => dateBlocksTechnology.value,
);
const coolingEditor = useCoolingEditor(
  batch,
  i18n,
  (command) => setTechnologyIntent("cooling", command),
  () => dateBlocksTechnology.value,
);
const mashPhEditor = useMashPhEditor(
  batch,
  hass,
  i18n,
  reloadRequired,
  (command) => setTechnologyIntent("mash_ph", command),
  () => dateBlocksTechnology.value,
);
const { grainEdited, grainOutdated, resetGrain } = grainEditor;
const { coolingFormView, coolingChanges, savedCooling, resetCooling } = coolingEditor;
const { mashPhDraft, savedMashPh, saveMashPh, resetMashPh } = mashPhEditor;
const technologyEditable = computed(() => !!batch.value?.edit_form && !!hass.value?.user);
const dateBlocksTechnology = computed(() => entry.value === "date" || Boolean(dateReadback.value));
const dateReadback = ref<string>();
const technologyPending = computed(() => pending.value || dateBlocksTechnology.value);
const {
  technologyIntents,
  technologyFlight,
  technologyFailure,
  reconcileTechnology,
  setTechnologyIntent,
  discardTechnology,
  flushTechnology,
  retryTechnology,
} = useTechnologyWrites({
  batchId: id,
  session,
  hass,
  onlineContext,
  pending: () => pending.value,
  marker: () => props.markTechnology,
  technologyReview: () => props.technologyReview,
  grainEdited,
  mashPhDraft,
  savedMashPh,
  resetGrain,
  resetCooling,
  resetMashPh,
  clearCoolingChanges: () => {
    coolingChanges.value = {};
  },
  restorePrechiller: () =>
    coolingFormView.value?.setBoolean(
      "use_prechiller",
      savedCooling.value?.use_prechiller === true,
    ),
  leaveAfterMissing: () => leaveAfterMissing(),
});
const waterPlan = useTemplateRef<InstanceType<typeof BatchWaterPlan>>("waterPlan");
const hopEditor = useTemplateRef<InstanceType<typeof BatchHopPlan>>("hopEditor");
const hopRecoverySlot = useTemplateRef<HTMLElement>("hopRecoverySlot");
function focusBatchTab() {
  tablist.value?.querySelector<HTMLElement>(`[panel="${tab.value}"]`)?.focus();
}

function recoverTechnology() {
  if (tab.value === "technology") return;
  selectTab("technology");
  void nextTick(() => {
    if (tab.value !== "technology") return;
    if (hopEditor.value?.focusRecoveryOwner()) return;
    if (waterDirty.value && waterPlan.value?.focusRecoveryOwner()) return;
    if (grainHeading.value) grainHeading.value.focus();
    else focusBatchTab();
  });
}

function leavePlanning() {
  if (dateReadback.value) return;
  if (tab.value === "technology" && hopEditor.value?.back()) return;
  if (technologyBlocked() || (tab.value !== "technology" && waterDirty.value)) {
    recoverTechnology();
    return;
  }
  emit("back");
}

function technologyBlocked() {
  return !!(
    hopEditor.value?.editing ||
    hopEditor.value?.unresolved ||
    grainEdited.value ||
    mashPhDraft.value ||
    technologyIntents.value.size ||
    technologyFlight.value ||
    reconcileTechnology.value ||
    technologyFailure.value ||
    props.technologyReview
  );
}

const shoppingDraft = (id && props.shoppingSession?.draft) || createShoppingDraft();
const shopping = computed(() => shoppingDraft.value?.sending ?? false);
const {
  preparationPending,
  preparationPlan,
  mountedPreparationPlan,
  reloadPreparation,
  exportPending,
  menuDisabled,
  batchState,
  exportStart,
  canDelete,
  dialog,
  confirming,
  deleteFailure,
  deletePending,
  uncertain,
  leaveAfterMissing,
  brewDates,
  selectMoreAction,
  setExporter,
} = useBatchOverview({
  session,
  id,
  deletion: props.deletion,
  exportLease: props.exportLease,
  pending: () => pending.value,
  busy: () => busy.value,
  tab: () => tab.value,
  catalog: (uncertain) => emit("catalog", uncertain),
});
watch(
  [batch, batchState, () => props.carbonationNavigation?.position],
  ([loaded, stage, position]) => {
    if (loaded && position && stage !== "completed") props.carbonationNavigation?.list();
  },
  { immediate: true, flush: "post" },
);
const busy = computed(
  () =>
    (running.value && !refreshing.value) ||
    shopping.value ||
    preparationPending.value ||
    attempt.value?.phase === "pending",
);
const pending = computed(() => busy.value || deletePending.value);
const carbonation = useTemplateRef<InstanceType<typeof BatchCarbonation>>("carbonation");
onScopeDispose(() => {
  if (attached()) clearStart();
});
const localTab = ref<BatchTab>(id && (draft || resumeStart) ? "technology" : "overview");
const tab = computed({
  get: () => props.tab ?? localTab.value,
  set(value: BatchTab) {
    localTab.value = value;
    emit("tab", value);
  },
});
const portions = computed(() => {
  const brew = batch.value?.batch.brew;
  return brew && "journal" in brew ? fermentationPortions(brew.journal) : [];
});
defineExpose({
  overviewFermentation: computed(() =>
    batch.value
      ? { batchId: id, portions: portions.value, visible: tab.value === "overview" }
      : undefined,
  ),
  pending: computed(
    () =>
      pending.value ||
      Boolean(dateReadback.value) ||
      technologyBlocked() ||
      carbonation.value?.navigationBlocked,
  ),
});
const tablist = useTemplateRef<HTMLElement>("tablist");

// HA keeps the active tab on reattach, but Chromium can reset its strip's scroll position.
watch(
  [attached, tablist],
  async ([active, group], _, cleanup) => {
    if (!active || !group) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    await customElements.whenDefined("ha-tab-group");
    await (group as HTMLElement & { updateComplete?: Promise<unknown> }).updateComplete;
    if (!current || !group.isConnected) return;
    const strip = group.shadowRoot?.querySelector<HTMLElement>(".nav");
    const selected = group.querySelector<HTMLElement>(`[panel="${tab.value}"]`);
    if (!strip || !selected) return;
    const band = strip.getBoundingClientRect();
    const bounds = selected.getBoundingClientRect();
    if (bounds.left < band.left) strip.scrollLeft += bounds.left - band.left;
    else if (bounds.right > band.right) strip.scrollLeft += bounds.right - band.right;
  },
  { flush: "post" },
);

function selectTab(name: string) {
  const item = tabs.find((entry) => entry === name);
  if (!item || item === tab.value || carbonation.value?.navigationBlocked) return;
  if (tab.value === "technology" && mashPhDraft.value && !dateBlocksTechnology.value)
    saveMashPh(mashPhDraft.value);
  tab.value = item;
}

function restoreStartTab() {
  if (entry.value === "start" && props.tab !== "technology") tab.value = "technology";
}
onMounted(restoreStartTab);
watch(attached, (active) => {
  if (active) restoreStartTab();
});

const startTrigger = useTemplateRef<HTMLElement>("startTrigger");
const batchHeading = useTemplateRef<HTMLElement>("batchHeading");
function focusBatchHeading() {
  const heading = batchHeading.value;
  heading?.focus({ preventScroll: true });
  return Boolean(heading);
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
    !dateBlocksTechnology.value &&
    status.value !== undefined &&
    !batch.value?.scaling_outdated &&
    !startDiagnosticReasons.value.length &&
    !batch.value?.extract_main_water_required &&
    !batch.value?.juice_base_status &&
    !technologyBlocked() &&
    !waterDirty.value &&
    !activeScale.value &&
    !mineralizationPending.value &&
    !waterBlock.value,
);
const startReasons = computed(() => {
  const block = waterBlock.value;
  const juice = batch.value?.juice_base_status;
  return (
    [
      ...startDiagnosticReasons.value,
      juice && (`ui.planning.juice_base_${juice}` as const),
      batch.value?.extract_main_water_required && "ui.planning.extract_main_water_required",
      batch.value?.scaling_outdated && "ui.planning.scaling_outdated",
      block === "required"
        ? "ui.planning.mineralization_missing"
        : block && (`ui.planning.status.${block}` as const),
      !hopEditor.value?.editing &&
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
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, hass.value!.language, hass.value?.locale?.number_format),
);

const dateForm = computed<FormDefinition | undefined>(() => {
  const base = batch.value?.edit_form;
  if (batchState.value !== "planned" || !hass.value?.user || !base) return undefined;
  const field = base.schema.find(({ name }) => name === "planned_at");
  return field ? { data: base.data, schema: [field] } : undefined;
});

const dateTrigger = useTemplateRef<HTMLElement>("dateTrigger");
const returnDateFocus = ref(false);
function closeDate() {
  entry.value = undefined;
  returnDateFocus.value = true;
}

watch(
  [pending, running, returnDateFocus],
  async ([busy, reading, restore]) => {
    if (busy || reading || !restore) return;
    returnDateFocus.value = false;
    if (tab.value !== "technology" || !attached()) return;
    const trigger = dateTrigger.value;
    if (!trigger || !dateAvailable()) {
      focusBatchTab();
      return;
    }
    const target = (await formControl(trigger)) ?? trigger;
    if (trigger === dateTrigger.value && !entry.value && dateAvailable())
      target.focus({ preventScroll: true });
  },
  { flush: "post" },
);

watch(dateForm, (form) => {
  if (!form && entry.value === "date") closeDate();
});

function dateAvailable() {
  return (
    !!dateForm.value &&
    tab.value === "technology" &&
    onlineContext.value &&
    !menuDisabled.value &&
    !dateReadback.value &&
    !technologyBlocked() &&
    !waterDirty.value &&
    !activeScale.value &&
    !mineralizationPending.value &&
    !processDirty.value
  );
}

const dateEditor = useTemplateRef<InstanceType<typeof BreweryForm>>("dateEditor");
async function editDate() {
  if (entry.value || !dateAvailable()) return;
  entry.value = "date";
  await nextTick();
  const form = dateEditor.value?.$el;
  if (entry.value === "date" && tab.value === "technology" && form instanceof HTMLFormElement)
    form.querySelector("input")?.focus({ preventScroll: true });
}

function cancelDate() {
  if (entry.value === "date" && !pending.value && !dateReadback.value) closeDate();
}

const savedRecipe = computed(() => {
  const brew = batch.value?.batch.brew;
  return batch.value?.effective_recipe ?? (brew && "recipe" in brew ? brew.recipe : undefined);
});
const batchStyle = computed(() => {
  const style = batch.value?.bjcp_style;
  const recipe = savedRecipe.value?.beerjson;
  if (style) return translateBjcpStyle(i18n.value, style);
  if (recipe?.style?.name) return recipe.style.name;
  if (recipe?.type === "soda") {
    const glass = batch.value?.glass;
    if (glass === "highball") return i18n.value.t("ui.planning.heading_schorle");
    if (glass === "tumbler") return i18n.value.t("ui.planning.heading_water");
    return i18n.value.t("ui.planning.heading_beverage");
  }
  if (recipe?.type === "mead") return i18n.value.t("ui.planning.heading_mead");
  if (recipe?.type === "all grain" || recipe?.type === "extract" || recipe?.type === "partial mash")
    return i18n.value.t("ui.planning.heading_beer");
  return i18n.value.t("ui.planning.heading_beverage");
});
const styleCode = computed(() => {
  const recognized = batch.value?.bjcp_style;
  if (recognized) return recognized.code;
  const style = savedRecipe.value?.beerjson.style;
  const letter = style?.style_letter?.trim();
  if (style && /\bbjcp\b/i.test(style.style_guide) && style.category_number != null && letter)
    return `${style.category_number}${letter.toUpperCase()}`;
  return undefined;
});
const styleUrl = computed(() => batch.value?.bjcp_style?.official_url);
const sodaPlanning = computed(() => savedRecipe.value?.beerjson.type === "soda");
const applicableTabs = computed(() =>
  sodaPlanning.value ? tabs.filter((item) => item !== "fermentation") : tabs,
);
watch(sodaPlanning, (soda) => {
  if (soda && tab.value === "fermentation") selectTab("overview");
});
const nonGrainPlanning = computed(
  () =>
    (savedRecipe.value?.beerjson.type === "extract" ||
      savedRecipe.value?.beerjson.type === "mead") &&
    Boolean(batch.value?.edit_form),
);
const authorBoil = computed(() => (savedRecipe.value?.beerjson.boil?.boil_time.value ?? 0) > 0);
const processModes = ["mix", "heat", "boil"] as const;
const processMode = ref<(typeof processModes)[number]>("mix");
const processDuration = ref("");
const processTemperature = ref("");
const durationSeconds = computed(() => parseDecimal(processDuration.value));
const temperatureC = computed(() => parseDecimal(processTemperature.value));
const processEditor = useTemplateRef<HTMLElement>("processEditor");
const { state: processControl } = useHaComponents(
  () => ["radios"],
  () => hass.value,
  () => processEditor.value,
);
const processDisabled = computed(
  () => !technologyEditable.value || technologyPending.value || reloadRequired.value,
);
const processDirty = computed(() => {
  if (!nonGrainPlanning.value || authorBoil.value) return false;
  const current = batch.value;
  const saved = current?.batch.clarifications?.process;
  const valid = saved?.recipe_revision === current?.recipe_revision ? saved : undefined;
  return (
    processMode.value !== (current?.process_selection?.mode ?? "mix") ||
    durationSeconds.value !== valid?.duration_seconds ||
    temperatureC.value !== valid?.temperature_c ||
    (processDuration.value !== "" && durationSeconds.value === undefined) ||
    (processTemperature.value !== "" && temperatureC.value === undefined)
  );
});

function chooseProcessMode(value: string) {
  if (processDisabled.value) return;
  const mode = processModes.find((option) => option === value);
  if (mode) processMode.value = mode;
}
function restoreProcess() {
  const current = batch.value;
  const saved = current?.batch.clarifications?.process;
  const valid = saved?.recipe_revision === current?.recipe_revision ? saved : undefined;
  const mode = current?.process_selection?.mode;
  processMode.value = processModes.find((option) => option === mode) ?? "mix";
  const formatDecimal = decimalFormatter(language.value, numberFormat.value);
  processDuration.value =
    valid?.duration_seconds === undefined ? "" : formatDecimal(valid.duration_seconds);
  processTemperature.value =
    valid?.temperature_c === undefined ? "" : formatDecimal(valid.temperature_c);
}
watch(batch, restoreProcess, { immediate: true });
const hasProcessParameters = computed(
  () =>
    processMode.value === "mix" ||
    (durationSeconds.value !== undefined &&
      Number.isSafeInteger(durationSeconds.value) &&
      durationSeconds.value > 0 &&
      (processMode.value !== "heat" || temperatureC.value !== undefined)),
);
function saveProcess(liquidBaseConfirmed = false) {
  const current = batch.value;
  if (
    processDisabled.value ||
    !current ||
    current.recipe_revision === undefined ||
    !nonGrainPlanning.value ||
    (!authorBoil.value && !hasProcessParameters.value)
  )
    return;
  const mode = authorBoil.value ? "boil" : processMode.value;
  const expected_recipe_revision = current.recipe_revision;
  const duration_seconds = mode === "mix" || authorBoil.value ? undefined : durationSeconds.value;
  const temperature_c = mode === "heat" ? temperatureC.value : undefined;
  const saved = current.batch.clarifications?.process;
  const confirmedJuice =
    liquidBaseConfirmed ||
    (saved?.recipe_revision === expected_recipe_revision &&
      saved.recipe_id === savedRecipe.value?.id &&
      saved.liquid_base_confirmed);
  void run(async (client) => {
    if (!client.user || reloadRequired.value) return;
    const epoch = session.connectionEpoch;
    try {
      await callBreweryWS(client, {
        type: "brewery/batches/confirm_process",
        ...revision(current),
        expected_recipe_revision,
        mode,
        ...(confirmedJuice ? { liquid_base_confirmed: true } : {}),
        ...(duration_seconds === undefined ? {} : { duration_seconds }),
        ...(temperature_c === undefined ? {} : { temperature_c }),
      });
    } catch (error) {
      const code = wsErrorCode(error);
      if (
        !session.disposed &&
        epoch === session.connectionEpoch &&
        (typeof code !== "string" || !definiteWaterRejections.has(code))
      )
        reloadRequired.value = true;
      throw error;
    }
    if (!session.disposed && epoch === session.connectionEpoch) await read(client);
  });
}
const waterEditor = useWaterVolumeEditor({
  session,
  id,
  getRecipeId: () => props.recipeId,
  entry,
  restored,
  readDraft: () => draft,
  savedRecipe,
  formatter,
  saveDraft,
  animateSection,
  blocked: () => technologyPending.value || Boolean(uncertainCreate.value),
  uncertainCreation: () => Boolean(uncertainCreate.value),
  outsideWaterForm: (name) =>
    coolingNames.has(name) || mashPhNames.has(name) || name === "planned_at",
  leaveAfterMissing: () => leaveAfterMissing(),
});
const {
  scalePreview,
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
} = waterEditor;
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

async function cancelForm() {
  const group = entry.value;
  if (dateBlocksTechnology.value) return;
  if (group === "volumes") animateSection(group);
  const closeWater = planningVolumes.value;
  if (!id || closeWater) clearDraft();
  scalePreview.invalidateRequest();
  invalidateMineralization();
  if (entry.value) entry.value = undefined;
  else emit("back");
  if (closeWater) {
    await nextTick();
    waterEditTrigger.value?.focus({ preventScroll: true });
  } else if (group === "start") {
    await nextTick();
    startTrigger.value?.focus({ preventScroll: true });
  }
}

const recipeName = computed(
  () =>
    savedRecipe.value?.beerjson.name ?? batch.value?.recipe_name ?? creationPlan.value?.recipe_name,
);
const showReloadRetry = computed(
  () =>
    reloadRequired.value &&
    !hopEditor.value?.unresolved &&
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

const { openStart, clearStart, invalidateStart, start } = useBatchStart({
  id,
  batch,
  entry,
  startDraft,
  pending,
  reloadRequired,
  canStart,
  clearDraft,
  run,
  writeContext: () => {
    const epoch = session.connectionEpoch;
    return () => !session.disposed && epoch === session.connectionEpoch;
  },
  accept(result, client) {
    batchTimeZone.value = client.config?.time_zone ?? "UTC";
    batch.value = result;
  },
  openBrew(batchId) {
    if (!session.disposed) emit("openBrew", batchId, recipeName.value);
  },
});

connect();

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

const saveWaterVolumes = useWaterPlanning({
  session,
  scalePreview,
  formHasScale: hasScaleField,
  calculation,
  currentQuote,
  removeLegacySalts,
  technologyFailure,
  reconcileTechnology,
  technologyReview: () => props.technologyReview,
  marker: () => props.markTechnology,
  currentUser: () => (hass.value?.user ? (hass.value.user.id ?? null) : undefined),
  clearOnConfirmation: (id) => props.drafts?.clearOnConfirmation(props.recipeId, id),
  saving: (value) => {
    savingVolumes = value;
  },
  resetDraft,
  draftGeneration: () => (entry.value === "volumes" ? waterDraftGeneration : undefined),
  finish() {
    if (planningVolumes.value) animateSection("volumes");
    entry.value = undefined;
    quote.value = undefined;
  },
});

function submitVolumes(values: FormValues) {
  if (!dateBlocksTechnology.value && planningVolumes.value) saveWaterVolumes(values);
}

function reschedule(values: FormValues) {
  const current = batch.value;
  if (!current || entry.value !== "date" || !dateAvailable()) return;
  void run(async (client) => {
    const epoch = session.connectionEpoch;
    const planned_at = date(values, client);
    if (!planned_at) return;
    try {
      await callBreweryWS(client, {
        type: "brewery/batches/reschedule",
        ...revision(current),
        planned_at,
      });
    } catch (error) {
      const code = wsErrorCode(error);
      if (
        !session.disposed &&
        (epoch !== session.connectionEpoch ||
          typeof code !== "string" ||
          !definiteWaterRejections.has(code))
      ) {
        dateReadback.value = planned_at;
        reloadRequired.value = true;
      }
      throw error;
    }
    if (session.disposed) return;
    dateReadback.value = planned_at;
    if (epoch !== session.connectionEpoch) return;
    await read(client);
  });
}

waterEditor.watchPreviews();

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
    :back-disabled="pending || Boolean(dateReadback)"
    @back="leavePlanning"
  >
    <template v-if="batch && recipeName" #heading>
      <RecipeHeading
        :glass="batch.glass"
        :carbonated="batch.carbonated"
        :color="savedRecipe?.beerjson.color_estimate"
      >
        <h2 ref="batchHeading" tabindex="-1">{{ recipeName }}</h2>
        <div class="batch-subtitle">
          {{ batchStyle
          }}<template v-if="styleCode">
            ·
            <a v-if="styleUrl" :href="styleUrl" target="_blank" rel="noopener noreferrer"
              >BJCP {{ styleCode }}</a
            >
            <template v-else>BJCP {{ styleCode }}</template>
          </template>
        </div>
      </RecipeHeading>
    </template>
    <ha-alert v-if="uncertain" alert-type="error" role="alert">
      {{ i18n.t("ui.deletion.uncertain") }}
    </ha-alert>
    <ha-alert v-if="dialog === 'error'" alert-type="error" role="alert">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>

    <div ref="hopRecoverySlot" class="hop-recovery-slot" />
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
      <ha-tab-group
        ref="tablist"
        class="batch-tabs"
        :without-scroll-controls="true"
        role="group"
        :aria-label="i18n.t('batch.title')"
        :active="tab"
        @wa-tab-show="selectTab($event.detail.name)"
      >
        <ha-tab-group-tab
          v-for="item in applicableTabs"
          :key="item"
          :id="`batch-tab-${item}`"
          slot="nav"
          :panel="item"
          :active.prop="tab === item"
          :tabindex="tab === item ? 0 : -1"
          v-bind="item !== tab && carbonation?.navigationBlocked ? { disabled: true } : {}"
          :aria-controls="`batch-panel-${item}`"
        >
          {{ i18n.t(`ui.planning.tabs.${item}`) }}
        </ha-tab-group-tab>
      </ha-tab-group>
      <ha-button
        v-if="
          batchState === 'planned' && tab !== 'technology' && (technologyBlocked() || waterDirty)
        "
        type="button"
        appearance="plain"
        class="brewery-button-wrap brewery-button-wrap-roomy"
        @click="recoverTechnology"
      >
        {{ i18n.t("ui.planning.technology_unconfirmed") }}
      </ha-button>
    </template>
    <RecipeHeading
      v-if="creationPlan"
      class="creation-heading"
      :glass="creationHeading?.glass"
      :carbonated="creationHeading?.carbonated"
      :color="creationHeading?.color_estimate"
    >
      <h2 ref="creationHeadingView" tabindex="-1">{{ creationPlan.recipe_name }}</h2>
      <div v-if="creationMetrics">{{ creationMetrics }}</div>
      <span v-if="creationHeading" class="visually-hidden">
        {{ colorDescription(creationHeading.color_estimate, formatter, i18n, "source") }}
      </span>
    </RecipeHeading>
    <template v-if="batch || !reloadRequired || creationFields || uncertainCreate">
      <BatchCreationForm
        v-if="creationFields || uncertainCreate"
        :creation-fields="creationFields"
        :uncertain-create="Boolean(uncertainCreate)"
        :can-repeat-create="canRepeatCreate"
        :restored="restored"
        :pending="pending"
        :confirm-disabled="reloadRequired || running"
        @draft-change="saveDraft({ form: $event })"
        @draft-focus="saveDraftFocus"
        @confirm="createBatch"
        @cancel="cancelForm"
        @repeat="repeatCreate"
      />
      <BatchOverview
        v-if="batch"
        :visible="tab === 'overview'"
        :portions="portions"
        :fermentation-data="fermentationData"
        :soda="sodaPlanning"
        :batch="batch"
        :saved-recipe="savedRecipe"
        :reload-required="reloadRequired"
        :focus-heading="focusBatchHeading"
      >
        <BatchOverviewActions
          :batch="batch"
          :entry="entry"
          :exporter-ref="setExporter"
          :export-start="exportStart"
          :recipe-creation="recipeCreation"
          :export-disabled="
            running ||
            shopping ||
            preparationPending ||
            deletePending ||
            confirming ||
            reloadRequired
          "
          :running="running"
          :export-pending="exportPending"
          :menu-disabled="menuDisabled"
          :can-delete="canDelete"
          :dialog-ready="dialog === 'ready'"
          :select-more-action="selectMoreAction"
          @scale-outdated="refreshAfterExport"
        />
      </BatchOverview>
      <BatchTechnology
        v-if="batch"
        :batch="batch"
        :id-present="Boolean(id)"
        :visible="tab === 'technology'"
        :grain-editor="grainEditor"
        :mash-ph-editor="mashPhEditor"
        :cooling-editor="coolingEditor"
        :grain-heading="grainHeadingElement"
        :editable="technologyEditable && !dateBlocksTechnology"
        :pending="technologyPending"
        :reload-required="reloadRequired"
        :reload-delegated="Boolean(hopEditor?.unresolved)"
        :review="technologyReview"
        :writing="technologyFlight"
        :failure="technologyFailure"
        @discard="discardTechnology"
        @retry="retryTechnology"
        @reload="
          run(async (client) => {
            await read(client);
          })
        "
      >
        <BatchBrewHeading
          :state="batchState"
          :dates="brewDates"
          :preparation="sodaPlanning || savedRecipe?.beerjson.type === 'mead'"
          :hass="hass"
          :time-zone="batchTimeZone"
        >
          <ha-icon-button
            v-if="dateForm"
            ref="dateTrigger"
            :path="pencilIcon"
            :label="i18n.t('ui.planning.reschedule')"
            :title="i18n.t('ui.planning.reschedule')"
            :disabled.prop="Boolean(entry) || !dateAvailable()"
            @click="editDate"
          />
        </BatchBrewHeading>
        <BreweryForm
          v-if="entry === 'date' && dateForm && hass"
          ref="dateEditor"
          :definition="dateForm"
          :hass="hass"
          :i18n="i18n"
          :pending="pending || Boolean(dateReadback)"
          :confirm-disabled="!dateAvailable()"
          @confirm="reschedule"
          @cancel="cancelDate"
        />
        <section v-if="nonGrainPlanning" class="process-settings">
          <h3 class="technology-heading">
            <TechnologyHeadingIcon kind="process" />
            {{ i18n.t("ui.planning.process_title") }}
          </h3>
          <template v-if="authorBoil">
            <p>{{ i18n.t("ui.planning.process_author_boil") }}</p>
            <ha-button
              v-if="batch.process_selection?.status === 'confirmation_required'"
              type="button"
              :disabled="!technologyEditable || technologyPending || reloadRequired"
              @click="saveProcess()"
            >
              {{ i18n.t("ui.planning.process_confirm") }}
            </ha-button>
          </template>
          <fieldset v-else ref="processEditor" :disabled="processDisabled">
            <ha-radio-group
              v-if="processControl === 'ready'"
              :label="i18n.t('ui.planning.process_title')"
              :value.prop="processMode"
              :disabled.prop="processDisabled"
              orientation="vertical"
              @change="chooseProcessMode($event.currentTarget.value)"
            >
              <ha-radio-option v-for="mode in processModes" :key="mode" :value="mode">
                {{ i18n.t(`ui.planning.process_${mode}`) }}
              </ha-radio-option>
            </ha-radio-group>
            <p v-else-if="processControl === 'error'" role="status">
              {{ i18n.t("ui.states.component_unavailable") }}
            </p>
            <DecimalInput
              v-if="processMode !== 'mix'"
              :value="processDuration"
              :label="i18n.t('ui.planning.process_duration')"
              :disabled="processDisabled"
              upgrade-ha-input
              @input="processDuration = $event"
            />
            <DecimalInput
              v-if="processMode === 'heat'"
              :value="processTemperature"
              :label="i18n.t('ui.planning.process_temperature')"
              :disabled="processDisabled"
              signed
              upgrade-ha-input
              @input="processTemperature = $event"
            />
            <ha-button
              type="button"
              :disabled="processDisabled || processControl !== 'ready' || !hasProcessParameters"
              @click="saveProcess()"
            >
              {{ i18n.t("ui.planning.process_confirm") }}
            </ha-button>
            <ha-button
              type="button"
              appearance="plain"
              :disabled="processDisabled"
              @click="restoreProcess"
            >
              {{ i18n.t("ui.actions.cancel") }}
            </ha-button>
            <p v-if="batch.process_selection?.status === 'confirmation_required'" role="status">
              {{ i18n.t("ui.planning.process_confirmation_required") }}
            </p>
          </fieldset>
          <ha-button
            v-if="batch.juice_base_status === 'confirmation_required'"
            type="button"
            :disabled="
              !technologyEditable ||
              technologyPending ||
              reloadRequired ||
              (!authorBoil && (processControl !== 'ready' || !hasProcessParameters))
            "
            @click="saveProcess(true)"
          >
            {{ i18n.t("ui.planning.juice_base_confirm") }}
          </ha-button>
        </section>
        <BatchWaterPlan
          ref="waterPlan"
          :batch="batch"
          :id="id"
          :editor="waterEditor"
          :running="running"
          :saved-recipe="savedRecipe"
          :entry="entry"
          :animation-intent="animationIntent"
          :formatter="formatter"
          :restored="restored"
          :has-drafts="Boolean(drafts)"
          :pending="technologyPending"
          :reload-required="reloadRequired"
          :uncertain-create="Boolean(uncertainCreate)"
          :technology-editable="technologyEditable"
          :technology-failure="technologyFailure"
          :technology-review="technologyReview"
          @edit="editVolumes"
          @draft-change="saveDraft({ form: $event })"
          @draft-focus="saveDraftFocus"
          @editor-change="markWaterDraftEdited"
          @confirm="submitVolumes"
          @cancel="cancelForm"
          @retry-technology="retryTechnology"
        />
        <template #hops>
          <BatchHopPlan
            ref="hopEditor"
            :batch="batch"
            :session="session"
            :editable="technologyEditable && !dateBlocksTechnology"
            :pending="technologyPending"
            :hop-write="hopWriteRef"
            :recovery-target="tab !== 'technology' ? hopRecoverySlot : undefined"
            @focus-recovery-return="focusBatchTab"
          />
        </template>
        <template #actions>
          <BatchPreparation
            v-if="mountedPreparationPlan"
            v-show="preparationPlan && !entry && hass?.user"
            ref="preparation"
            :batch-id="batch.batch.id"
            :session="preparationSession"
            :revision="mountedPreparationPlan.revision"
            :recipe-revision="mountedPreparationPlan.recipeRevision"
            :suggestions="mountedPreparationPlan.suggestions"
            :visible="tab === 'technology' && Boolean(preparationPlan && !entry && hass?.user)"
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
              :confirm-disabled="
                reloadRequired ||
                !canStart ||
                (batch.hop_plan_outdated === true && !startDraft.useRecipeHops)
              "
              :confirm-description="startDescription"
              @confirm="start"
              @cancel="cancelForm"
            >
              <ha-checkbox
                v-if="batch.hop_plan_outdated"
                class="use-recipe-hops"
                :aria-label="i18n.t('ui.planning.use_recipe_hops')"
                :checked.prop="startDraft.useRecipeHops === true"
                :disabled.prop="pending || reloadRequired"
                @change="chooseRecipeHops"
              >
                {{ i18n.t("ui.planning.use_recipe_hops") }}
              </ha-checkbox>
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
          <template v-if="!entry || entry === 'volumes'">
            <ContextMessage
              v-if="grainOutdated && batchState === 'planned'"
              severity="warning"
              code="batch.messages.milling_selection_outdated"
            >
              {{ i18n.t("batch.messages.milling_selection_outdated") }}
            </ContextMessage>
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
            <BatchActionRow>
              <template
                v-if="batchState !== 'planned' || (batch.start_form && hass?.user)"
                #primary
              >
                <ha-button
                  v-if="isTerminalStage(batchState)"
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  appearance="filled"
                  variant="brand"
                  :disabled="batchState === 'cancelled' ? menuDisabled : pending || reloadRequired"
                  :loading.prop="opening?.name === 'report'"
                  @click="emit('openCompletedReport', batch.batch.id, recipeName)"
                >
                  {{ i18n.t("brew.report.title") }}
                </ha-button>
                <ha-button
                  v-else-if="batchState === 'active'"
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  appearance="filled"
                  variant="brand"
                  :disabled="pending || reloadRequired"
                  :loading.prop="opening?.name === 'brew'"
                  @click="emit('openBrew', batch.batch.id, recipeName)"
                >
                  {{ i18n.t("brew.actions.open") }}
                </ha-button>
                <ha-button
                  v-else
                  ref="startTrigger"
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  type="button"
                  appearance="filled"
                  variant="brand"
                  :disabled.prop="pending || reloadRequired || !canStart"
                  v-describe="startDescription"
                  @click="openStart"
                >
                  {{ i18n.t("ui.planning.start") }}
                </ha-button>
              </template>
              <template v-if="!entry && batchState !== 'planned'" #more>
                <MoreActions
                  :disabled="menuDisabled"
                  :opening="opening?.name === 'journal'"
                  @select="
                    !menuDisabled && tab === 'technology' && emit('openJournal', batch.batch.id)
                  "
                >
                  <ha-dropdown-item value="journal" :disabled="menuDisabled">
                    {{ i18n.t("brew.actions.open_journal") }}
                  </ha-dropdown-item>
                </MoreActions>
              </template>
            </BatchActionRow>
          </template>
        </template>
      </BatchTechnology>
      <BatchIngredients
        v-if="batch"
        v-model:shopping-draft="shoppingDraft"
        :batch="batch"
        :saved-recipe="savedRecipe"
        :saved-doses="savedDoses"
        :vessel-labels="waterEditor.vesselLabels.value"
        :visible="tab === 'ingredients'"
        :stale="reloadRequired || refreshingShopping"
        :disabled="
          (running && !refreshingShopping) ||
          preparationPending ||
          exportPending ||
          deletePending ||
          confirming ||
          Boolean(entry)
        "
      />
      <div
        v-if="batch && !sodaPlanning"
        v-show="tab === 'fermentation'"
        id="batch-panel-fermentation"
        role="tabpanel"
        aria-labelledby="batch-tab-fermentation"
        tabindex="0"
      >
        <FermentationOutlet
          :batch-id="batch.batch.id"
          :anchors="portions"
          :stale="reloadRequired"
          :visible="tab === 'fermentation'"
          :on-linked="session.refreshFermentation"
        />
      </div>
      <div
        v-if="batch"
        v-show="tab === 'carbonation'"
        id="batch-panel-carbonation"
        role="tabpanel"
        aria-labelledby="batch-tab-carbonation"
        tabindex="0"
      >
        <BatchCarbonation
          v-if="batchState === 'completed'"
          :key="batch.batch.id"
          :batch-id="batch.batch.id"
          :parent="{ revision: batch.revision, sessions: batch.batch.carbonations }"
          ref="carbonation"
          :navigation="carbonationNavigation"
          :batch-stale="reloadRequired"
          :visible="tab === 'carbonation'"
        />
        <BreweryEmptyState
          v-else-if="!reloadRequired"
          icon="mdi:chart-bubble"
          :heading="i18n.translateDynamic('carbonation.unavailable')"
          :description="i18n.translateDynamic('carbonation.unavailable_description')"
        />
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
.hop-recovery-slot:empty {
  display: none;
}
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

.batch-tabs ha-tab-group-tab {
  flex: 1 0 auto;
}

.batch-tabs ha-tab-group-tab::part(base) {
  white-space: nowrap;
  overflow-wrap: normal;
}

.batch-subtitle {
  color: var(--secondary-text-color);
  overflow-wrap: anywhere;
}

.process-settings fieldset {
  display: grid;
  gap: var(--ha-space-3, 12px);
  border: 0;
  padding: 0;
  margin: 0;
  min-inline-size: 0;
}
</style>
