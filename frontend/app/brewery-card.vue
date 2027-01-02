<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onScopeDispose,
  provide,
  ref,
  shallowRef,
  shallowReactive,
  useTemplateRef,
  watch,
  type Ref,
} from "vue";
import { useStore } from "@nanostores/vue";
import { onSet } from "nanostores";
import type { HopWriteRef } from "../features/planning/technology/hops/hop-write-receipt";
import type { StartBrewSession } from "../features/planning/start/start-brew-draft";
import type { PreparationSession } from "../features/planning/overview/preparation-draft";
import type { ShoppingSession } from "../features/recipe/shopping-draft";
import type { PlanningDrafts } from "../features/planning/session/planning-draft";
import { useDelayedPending } from "../shared/components/use-delayed-pending";
import { carbonationScreen, type CardNavigation, type Screen } from "./navigation/card-navigation";
import { useCardScroll } from "./navigation/card-scroll";
import { missingBatchRoute } from "../features/brew/card-navigation-context";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../websocket/home-assistant";
import type { BrewState, Commands, RecipeResult } from "../websocket/models.jsonschema";
import { recipeCatalog } from "../features/catalog/recipe-catalog-api";
import type { ReportSnapshot } from "../features/report/use-brew-report";
import {
  reconcileActiveFermentationBatch,
  watchActiveFermentationBatch,
} from "../features/fermentation/fermentation-return";
import { useFermentationLookup } from "../features/fermentation/fermentation-data";
import FermentationPortionList from "../features/fermentation/fermentation-portion-list.vue";
import {
  fermentationOutletKey,
  type FermentationOutlet,
} from "../features/fermentation/fermentation-portions";
import BrewReportScreen from "../features/report/brew-report-screen.vue";
import { createBrewNotePosition } from "../features/brew/brew-note-reading";
import BrewScreen from "../features/brew/brew-screen.vue";
import BatchPlanning from "../features/planning/batch-planning.vue";
import RecipeCatalog from "../features/catalog/recipe-catalog.vue";
import CurrentBrew from "../features/brew/current-brew.vue";
import { waterWritesKey, type WaterWrite } from "../features/water/water-write";
import RecipeDetails from "../features/recipe/recipe-details.vue";
import RecipeImport from "../features/catalog/recipe-import.vue";
import { provideRecipeScreenUi, type CatalogFailure } from "../shared/components/recipe-screen-ui";

import type { BatchTab } from "../features/planning/batch-tabs";
import type { CarbonationNavigation } from "../features/planning/carbonation/carbonation-navigation";

const props = defineProps<{
  hass?: HomeAssistant;
  client?: Ref<HomeAssistant | undefined>;
  attached?: Ref<boolean>;
  navigation: CardNavigation;
  navigationIdentity?: string;
  ownsNavigationIdentity?: () => boolean;
  back: (key?: number) => void;
  currentBrew?: boolean;
  inView?: () => boolean;
  scrollHost?: HTMLElement;
  panelScroll?: boolean;
  planningDrafts?: PlanningDrafts;
  shoppingSession?: ShoppingSession;
  preparationSession?: PreparationSession;
  startSession?: StartBrewSession;
  hopWrites?: Map<string, HopWriteRef>;
}>();
const { navigation } = props;
const current = useStore(navigation.state);
const needsReview = useStore(navigation.needsReview);
const attached = () => props.attached?.value ?? true;
const hass = computed(() => (props.client ? props.client.value : props.hass));
const waterWrites = shallowReactive(new Map<string, WaterWrite>());
provide(waterWritesKey, waterWrites);
watch(
  computed<string | undefined>((previous) => (hass.value ? hass.value.user?.id : previous)),
  () => waterWrites.clear(),
  { flush: "sync" },
);
const ui = provideRecipeScreenUi(
  () => hass.value,
  attached,
  () => {
    const { entries, cursor } = current.value;
    const parent = entries[cursor - 1]?.screen;
    const nested = carbonationScreen(current.value.screen);
    if (nested) {
      const previous = carbonationScreen(parent)?.carbonation;
      if (previous?.sessionId) return "carbonation-session";
      return previous ? undefined : "carbonation-list";
    }
    const previous = parent?.name;
    if (previous === "passport-editor") return undefined;
    if (previous === "catalog" && props.currentBrew) return "active_brews";
    return previous;
  },
  props.navigationIdentity,
  props.ownsNavigationIdentity,
);
const { i18n, opening: indicator } = ui;
const missingBatch = ref(false);
const screen = computed(() => current.value.screen);
const carbonation = computed(() => carbonationScreen(screen.value));
const planningKey = computed(() => carbonation.value?.planningKey ?? current.value.key);
const planningScreen = computed(
  () => current.value.entries.find((entry) => entry.key === planningKey.value)?.screen,
);
let tabReturn: { key: number; tab: BatchTab } | undefined;
watch(
  () => current.value.key,
  (key) => {
    if (tabReturn?.key !== key) return;
    const { tab } = tabReturn;
    tabReturn = undefined;
    navigation.setBatchTab(tab);
  },
  { flush: "sync" },
);
function selectBatchTab(tab: BatchTab) {
  const page = carbonation.value;
  if (!page) navigation.setBatchTab(tab);
  else if (!active.value?.pending) {
    tabReturn = { key: page.planningKey, tab };
    props.back(page.planningKey);
  }
}
let confirmedCarbonation: { originKey: number; screen: Screen } | undefined;
watch(
  () => current.value.key,
  (key) => {
    const confirmed = confirmedCarbonation;
    if (!confirmed) return;
    confirmedCarbonation = undefined;
    if (key !== confirmed.originKey) return;
    // Finish the native pop before pushing the confirmed session from the list.
    queueMicrotask(() => {
      if (navigation.state.get().key === key && inView()) navigation.push(confirmed.screen, true);
    });
  },
);
const carbonationRoute = computed<CarbonationNavigation | undefined>(() => {
  const page = screen.value;
  if (page.name !== "planning" || !page.batchId) return undefined;
  const { batchId, recipeId } = page;
  const originKey = planningKey.value;
  const position = carbonation.value?.carbonation;
  return {
    position,
    interrupted: needsReview.value.some(
      (entry) => entry.kind === "batch-carbonation" && entry.id === batchId,
    ),
    markWrite: (pending) => navigation.markCarbonation(batchId, pending),
    open(target) {
      const previousStep = position?.editor?.kind;
      const nextStep = target.editor?.kind;
      const registrationStep =
        !target.sessionId &&
        !position?.sessionId &&
        ((previousStep === "method" && (nextStep === "mode" || nextStep === "new")) ||
          (previousStep === "mode" && nextStep === "new"));
      const nestedEditor =
        (previousStep === "journal" && target.editor?.kind === "fact" && target.editor.factId) ||
        (previousStep === "equipment_history" && nextStep === "equipment");
      if (
        navigation.state.get().screen !== page ||
        !inView() ||
        (position?.editor && !registrationStep && !nestedEditor) ||
        (position?.sessionId
          ? target.sessionId !== position.sessionId || !target.editor
          : Boolean(target.sessionId && target.editor))
      )
        return;
      navigation.push({
        name: "planning",
        recipeId,
        batchId,
        planningKey: originKey,
        carbonation: target,
      });
    },
    back: () => props.back(),
    list: () => props.back(originKey),
    confirmed(sessionId) {
      navigation.whenAttached(() => {
        const currentPage = carbonationScreen(navigation.state.get().screen);
        if (!currentPage || currentPage !== page || currentPage.planningKey !== originKey) return;
        if (!sessionId) props.back(originKey);
        else if (!currentPage.carbonation.sessionId) {
          const { entries, cursor } = navigation.state.get();
          const target = { ...currentPage, carbonation: { sessionId } };
          if (entries[cursor - 1]?.key === originKey) {
            navigation.replace(target, undefined, true);
          } else {
            confirmedCarbonation = { originKey, screen: target };
            props.back(originKey);
          }
        } else if (currentPage.carbonation.editor) props.back();
      });
    },
  };
});
const fermentationBatch = computed(() =>
  screen.value.name === "planning" || screen.value.name === "report"
    ? screen.value.batchId
    : undefined,
);
watchActiveFermentationBatch(
  () => fermentationBatch.value,
  () => hass.value?.user?.id,
  () => attached() && (props.inView?.() ?? true),
  props.navigationIdentity,
);
const fermentationOutlet = shallowRef<FermentationOutlet>();
// Keep the action and lookup mounted across outlets of the same batch.
const fermentationOwner = shallowRef<Omit<FermentationOutlet, "target">>();
provide(fermentationOutletKey, (outlet) => {
  fermentationOutlet.value = outlet;
  fermentationOwner.value = {
    batchId: outlet.batchId,
    anchors: outlet.anchors,
    report: outlet.report,
  };
  return () => {
    if (fermentationOutlet.value === outlet) fermentationOutlet.value = undefined;
  };
});
watch(
  fermentationBatch,
  () => {
    fermentationOwner.value = undefined;
    fermentationOutlet.value = undefined;
  },
  { flush: "sync" },
);
const activeFermentationOutlet = computed(() =>
  fermentationOutlet.value?.batchId === fermentationBatch.value
    ? fermentationOutlet.value
    : undefined,
);

const notePosition = shallowRef(createBrewNotePosition());
watch(
  screen,
  (to, from) => {
    const sameBrew =
      (to.name === "brew" || to.name === "journal") &&
      (from.name === "brew" || from.name === "journal") &&
      to.batchId === from.batchId;
    if (!sameBrew) notePosition.value = createBrewNotePosition();
  },
  { flush: "sync" },
);
watch(
  () => hass.value?.user?.id,
  (id, previous) => {
    if (id && previous && id !== previous) {
      notePosition.value.opened.value = undefined;
      notePosition.value.referenceGroups.value.clear();
    }
  },
);

const returningFromImport = ref(false);
watch(
  screen,
  (to, from) => {
    returningFromImport.value = to.name === "catalog" && from.name === "import" && !from.target;
  },
  { flush: "sync" },
);
const inView = () => props.inView?.() ?? true;
const restoreScroll = useCardScroll(
  props.scrollHost,
  Boolean(props.panelScroll),
  navigation,
  inView,
);
onMounted(restoreScroll);
watch(
  attached,
  (connected, _, onCleanup) => {
    if (!connected) {
      restoreScroll();
      return;
    }
    let current = true;
    onCleanup(() => (current = false));
    void nextTick(() => {
      if (current) restoreScroll(true);
    });
  },
  { flush: "sync" },
);
let overviewReturnKey: number | undefined;
watch(
  [() => current.value.key, screen],
  () => {
    const overviewReturn = overviewReturnKey === current.value.key;
    overviewReturnKey = undefined;
    restoreScroll(false, overviewReturn);
  },
  { flush: "post" },
);
const active = useTemplateRef<{
  pending: boolean;
  state?: BrewState;
  overviewFermentation?: InstanceType<typeof BatchPlanning>["overviewFermentation"];
}>("active");
const planningFermentation = computed(() => {
  const overview = active.value?.overviewFermentation;
  return overview?.batchId === fermentationBatch.value ? overview : undefined;
});
const { data: fermentationData } = useFermentationLookup(
  () =>
    planningFermentation.value?.portions ??
    (fermentationOwner.value?.batchId === fermentationBatch.value
      ? (fermentationOwner.value?.anchors ?? [])
      : []),
  false,
  () => Boolean(planningFermentation.value?.visible || activeFermentationOutlet.value),
  { ui, batchId: () => fermentationBatch.value },
);
onScopeDispose(
  onSet(navigation.state, ({ newValue, abort }) => {
    if (
      navigation.isPaused() ||
      (newValue.key !== navigation.state.get().key && active.value?.pending)
    )
      abort();
  }),
);

const deleteUncertain = ref(false);
watch(
  () => screen.value.name,
  (name) => {
    if (name !== "catalog") deleteUncertain.value = false;
  },
);
function returnToCatalog(uncertain = false) {
  if (!inView()) return;
  deleteUncertain.value = uncertain;
  navigation.replace({ name: "catalog" });
}

type PlanningRead =
  | { kind: "batch"; result: Commands["brewery/batches/get"]["result"] }
  | { kind: "form"; result: Commands["brewery/batches/create_form"]["result"] };
type BrewTarget = Extract<Screen, { batchId: string; name: "brew" | "journal" | "report" }>;
type ReadTarget = Extract<Screen, { name: "recipe" | "planning" }> | BrewTarget;
type Destination = {
  opened?: () => void;
  target: ReadTarget;
  mode?: "replace" | "reuse-forward";
};
type Opening = { destination: Destination; reading: boolean; failure?: CatalogFailure };
const opening = shallowRef<Opening>();
const showOpening = useDelayedPending(() => opening.value?.reading && opening.value);
watch(
  showOpening,
  (visible) => {
    const target = opening.value?.destination.target;
    indicator.value =
      visible && target && !opening.value?.failure
        ? { name: target.name, id: target.name === "recipe" ? target.id : target.batchId }
        : undefined;
  },
  { flush: "sync" },
);
let seed:
  | { screen: ReadTarget; recipe: RecipeResult }
  | { screen: ReadTarget; planning: PlanningRead }
  | { screen: ReadTarget; brew: BrewState }
  | { screen: ReadTarget; report: ReportSnapshot }
  | undefined;
const returnRecipeFocus = shallowRef<string>();
function reimported() {
  const currentScreen = screen.value;
  if (currentScreen.name === "import") returnRecipeFocus.value = currentScreen.target?.id;
  props.back();
}
const recipeSeed = (target: Screen) =>
  seed?.screen === target && "recipe" in seed ? seed.recipe : undefined;
const planningSeed = (target: Screen) =>
  seed?.screen === target && "planning" in seed ? seed.planning : undefined;

const brewSeed = (target: Screen) =>
  seed?.screen === target && "brew" in seed ? seed.brew : undefined;
const reportSeed = (target: Screen) =>
  seed?.screen === target && "report" in seed ? seed.report : undefined;

const reportExportFailure = shallowRef<CatalogFailure>();
watch(screen, () => (reportExportFailure.value = undefined), { flush: "sync" });
const exporting = shallowRef(false);
const showExport = useDelayedPending(() => exporting.value);
let cancelExport: (() => void) | undefined;
onScopeDispose(() => cancelExport?.());
function batchExportLease(batchId: string) {
  cancelExport?.();
  const origin = screen.value;
  const client = hass.value;
  const connection = client?.connection;
  let destination: Screen | undefined;
  let valid = true;

  function release() {
    if (!valid) return;
    valid = false;
    exporting.value = false;
    cancelExport = undefined;

    connection?.removeEventListener("disconnected", release);
    stop();
  }
  const stop = watch(
    [
      screen,
      attached,
      () => hass.value?.connection,
      () => hass.value?.user?.id,
      () => hass.value?.user?.is_admin,
    ],
    ([target, connected, currentConnection, user, admin]) => {
      if (
        !connected ||
        currentConnection !== connection ||
        user !== client?.user?.id ||
        admin !== client?.user?.is_admin
      ) {
        release();
      } else if (target !== origin) {
        if (!destination && target.name === "report" && target.batchId === batchId)
          destination = target;
        else release();
      } else if (destination) release();
    },
    { flush: "sync" },
  );
  exporting.value = true;
  cancelExport = release;
  connection?.addEventListener("disconnected", release);
  const current = () => valid && inView() && connection?.connected !== false;
  return {
    current,
    release,
    reportFailure(failure: CatalogFailure) {
      if (current() && destination === screen.value) reportExportFailure.value = failure;
    },
  };
}

let interruptedOpening: Destination | undefined;
watch(
  [screen, () => hass.value?.user?.is_admin],
  () => {
    opening.value = undefined;
    interruptedOpening = undefined;
    if (seed?.screen !== screen.value) seed = undefined;
    if (
      screen.value.name !== "import" &&
      (screen.value.name !== "recipe" || screen.value.id !== returnRecipeFocus.value)
    )
      returnRecipeFocus.value = undefined;
  },
  { flush: "sync" },
);
watch(
  [() => hass.value?.connection, attached],
  ([connection, connected], [previous], onCleanup) => {
    const disconnected = () => {
      if (opening.value?.reading) {
        interruptedOpening = opening.value.destination;
        opening.value = undefined;
      }
    };
    const ready = () => {
      const target = interruptedOpening;
      interruptedOpening = undefined;
      if (target && !opening.value) void openDestination(target);
    };
    if (!connected || connection !== previous) disconnected();
    if (!connected) return;
    if (connection?.connected !== false) ready();
    connection?.addEventListener("disconnected", disconnected);
    connection?.addEventListener("ready", ready);
    onCleanup(() => {
      connection?.removeEventListener("disconnected", disconnected);
      connection?.removeEventListener("ready", ready);
    });
  },
  { immediate: true, flush: "sync" },
);
onScopeDispose(() => {
  opening.value = undefined;
});

function openCreatedRecipe(id: string, opened: () => void) {
  void openDestination({ target: { name: "recipe", id }, opened });
}

function openObject(target: ReadTarget) {
  return openDestination({ target });
}

async function openDestination(destination: Destination) {
  const { target, mode } = destination;
  const client = hass.value;
  if (!client || !attached() || !inView() || active.value?.pending) return;
  if (client.connection?.connected === false) {
    const brew = active.value?.state;
    if (target.name === "journal" && brew?.batch_id === target.batchId) {
      seed = { screen: target, brew };
      navigation.push(target);
    }
    return;
  }
  const origin = screen.value;
  const hostWindow = props.scrollHost?.ownerDocument.defaultView ?? window;
  if (opening.value?.destination === destination && opening.value.reading) return;
  const request: Opening = {
    destination,
    reading: true,
    failure: opening.value?.destination === destination ? opening.value.failure : undefined,
  };
  opening.value = request;
  const valid = () =>
    opening.value === request &&
    screen.value === origin &&
    attached() &&
    inView() &&
    (mode === "replace" || !hostWindow.history.state?.dialog) &&
    client.connection?.connected !== false;
  try {
    if (target.name === "recipe") {
      const recipe = await recipeCatalog(client).get(target.id);
      if (!valid()) return;
      seed = { screen: target, recipe };
      navigation.push(target);
      if (screen.value === target) destination.opened?.();
    } else if (target.name === "planning") {
      const planning: PlanningRead = target.batchId
        ? {
            kind: "batch",
            result: await callBreweryWS(client, {
              type: "brewery/batches/get",
              batch_id: target.batchId,
            }),
          }
        : {
            kind: "form",
            result: await callBreweryWS(client, {
              type: "brewery/batches/create_form",
              recipe_id: target.recipeId,
            }),
          };
      if (!valid()) return;
      // A fresh catalog selection starts completed batches on Overview, even after Back.
      if (origin.name === "catalog" && planning.kind === "batch" && planning.result.completed_brew)
        navigation.push(target);
      else navigation.openPlanning(target.recipeId, target.batchId);
      const committed = navigation.state.get().screen;
      if (
        committed.name === "planning" &&
        committed.batchId === target.batchId &&
        target.batchId &&
        client.user?.id
      ) {
        reconcileActiveFermentationBatch(
          client.user.id,
          target.batchId,
          props.navigationIdentity,
          true,
        );
      }
      if (committed !== origin && committed.name === "planning")
        seed = { screen: committed, planning };
    } else {
      await readBrew(target, client, valid, mode);
    }
  } catch (error) {
    if (!valid()) return;
    const code = wsErrorCode(error);
    if (code === "recipe_not_found" || code === "batch_not_found") {
      opening.value = undefined;
      if (origin.name !== "catalog") returnToCatalog();
      else if (target.name === "brew") missingBatch.value = true;
      return;
    }
    const mismatch =
      code === "report_revision_mismatch" && i18n.value.t("brew.report.revision_mismatch");
    const failure = mismatch
      ? { message: mismatch, path: undefined }
      : await breweryWsError(client, error);
    if (valid()) opening.value = { destination, reading: false, failure };
  } finally {
    if (opening.value === request) opening.value = undefined;
  }
}

async function readBrew(
  target: BrewTarget,
  client: HomeAssistant,
  valid: () => boolean,
  mode?: Destination["mode"],
) {
  const batch_id = target.batchId;
  let brew: BrewState;
  try {
    brew = await callBreweryWS(client, { type: "brewery/brews/get", batch_id });
  } catch (error) {
    // An unstarted batch uses the same brew error as a removed batch.
    if (valid() && wsErrorCode(error) === "brew_not_started")
      await callBreweryWS(client, { type: "brewery/batches/get", batch_id });
    throw error;
  }
  if (!valid()) return;
  if (brew.batch_id !== batch_id) throw new Error("Unexpected brew snapshot");
  if (target.name === "report") {
    const report = await callBreweryWS(client, { type: "brewery/brews/report", batch_id });
    if (!valid()) return;
    if (report.batch_id !== batch_id || report.revision !== brew.revision)
      throw { code: "report_revision_mismatch" };
    seed = { screen: target, report: { state: brew, report } };
  } else seed = { screen: target, brew };

  if (mode === "replace") navigation.replace(target);
  else navigation.push(target, mode === "reuse-forward");
}

function confirmImport(key: number, origin: typeof screen.value) {
  return (id: string) => {
    if (
      inView() &&
      navigation.state.get().entries.some((entry) => entry.key === key && entry.screen === origin)
    )
      navigation.replace({ name: "recipe", id }, key);
  };
}

function leaveMissingBatch(batchId: string) {
  const active = navigation.state.get().screen;
  if (!("batchId" in active) || active.batchId !== batchId) return;
  missingBatch.value = true;
  returnToCatalog();
}

function openCurrentBrew(batchId: string, recipeId: string, recipeName: string) {
  if (!inView() || navigation.state.get().screen.name !== "catalog") return;
  void openObject({ name: "brew", batchId, recipeId, recipeName });
}

function openBrew(batchId: string, recipeName?: string) {
  const origin = navigation.state.get().screen;
  if (!inView() || origin.name !== "planning") return;
  void openDestination({
    target: { name: "brew", batchId, recipeId: origin.recipeId, recipeName },
  });
}

function openReportBatch() {
  const { screen, entries, cursor } = navigation.state.get();
  if (screen.name !== "report" || !screen.recipeId) return;
  const previous = entries[cursor - 1];
  if (previous?.screen.name === "planning" && previous.screen.batchId === screen.batchId) {
    overviewReturnKey = previous.key;
    navigation.replace(previous.screen, previous.key, { tab: "overview", scroll: 0 });
    return props.back();
  }
  void openObject({ name: "planning", recipeId: screen.recipeId, batchId: screen.batchId });
}

function openCompletedReport(batchId: string, recipeName?: string) {
  const origin = navigation.state.get().screen;
  if (!inView() || origin.name !== "planning") return;
  const report = { name: "report" as const, batchId, recipeId: origin.recipeId, recipeName };
  void openDestination({ target: report });
}

function openBrewReport(reason: "manual" | "finished" | "alreadyCompleted") {
  const { screen: origin, entries, cursor } = navigation.state.get();
  if (!inView() || origin.name !== "brew") return;
  const next = entries[cursor + 1]?.screen;
  const hasForwardReport = next?.name === "report" && next.batchId === origin.batchId;
  const report = { ...origin, name: "report" as const };
  if (hasForwardReport && reason === "alreadyCompleted") return;
  if (opening.value?.destination.target.name === "report" && reason !== "manual") return;
  void openDestination({
    target: report,
    mode: hasForwardReport ? "reuse-forward" : reason === "manual" ? undefined : "replace",
  });
}

const technologyNeedsReview = computed(() => {
  const page = screen.value;
  return (
    page.name === "planning" &&
    needsReview.value.some(
      (marker) => marker.kind === "batch-technology" && marker.id === page.batchId,
    )
  );
});
provide(missingBatchRoute, leaveMissingBatch);
</script>

<template>
  <div :class="{ panel: panelScroll }">
    <ha-alert
      class="interrupted-write"
      v-if="needsReview.length && hass?.user"
      alert-type="warning"
      role="alert"
    >
      {{ i18n.t("ui.navigation.interrupted_write") }}
      <div v-for="marker in needsReview" :key="JSON.stringify(marker)">
        {{ i18n.t(`ui.navigation.${marker.kind}`) }}
        <ha-button
          v-if="marker.kind !== 'batch-technology' && marker.kind !== 'batch-carbonation'"
          appearance="plain"
          @click="navigation.acknowledge(marker)"
        >
          {{ i18n.t("ui.navigation.verified") }}
        </ha-button>
      </div>
    </ha-alert>
    <div class="screen">
      <CurrentBrew
        v-if="screen.name === 'catalog' && currentBrew"
        class="screen-region"
        :auto-open="!current.canForward && !missingBatch"
        :panel="panelScroll"
        @open="openCurrentBrew"
      />
      <KeepAlive>
        <RecipeCatalog
          v-if="screen.name === 'catalog' && !currentBrew"
          class="screen-region"
          :delete-uncertain="deleteUncertain"
          :returning-from-import="returningFromImport"
          :panel="panelScroll"
          @import="navigation.push({ name: 'import' })"
          @open="(id) => openObject({ name: 'recipe', id })"
          @open-batch="(recipeId, batchId) => openObject({ name: 'planning', recipeId, batchId })"
        />
      </KeepAlive>
      <RecipeImport
        v-if="screen.name === 'import'"
        ref="active"
        :key="current.key"
        :can-back="current.canBack"
        :target="screen.target"
        :operation="navigation.importOperation(screen.target)"
        :confirm-import="screen.target ? undefined : confirmImport(current.key, screen)"
        @back="back()"
        @reimported="reimported"
      />
      <RecipeDetails
        v-else-if="screen.name === 'recipe'"
        ref="active"
        :id="screen.id"
        :initial-recipe="recipeSeed(screen)"
        :return-focus="returnRecipeFocus === screen.id"
        @return-focus-done="returnRecipeFocus = undefined"
        :deletion="navigation.deletion(screen)"
        :key="current.key"
        @plan="screen.name === 'recipe' && openObject({ name: 'planning', recipeId: screen.id })"
        @reimport="(target) => navigation.push({ name: 'import', target })"
        :can-back="current.canBack"
        @back="back()"
        @catalog="returnToCatalog"
      />
      <BatchPlanning
        v-else-if="screen.name === 'planning'"
        ref="active"
        :key="`${planningKey}:${screen.batchId ?? ''}`"
        :recipe-id="screen.recipeId"
        :initial-read="planningSeed(planningScreen ?? screen)"
        :creation="navigation.creation(planningKey, screen)"
        :fermentation-data="fermentationData"
        :export-lease="batchExportLease"
        :batch-id="screen.batchId"
        :technology-review="technologyNeedsReview"
        :mark-technology="navigation.markTechnology"
        :tab="carbonation ? 'carbonation' : current.context?.tab"
        :carbonation-navigation="carbonationRoute"
        @tab="selectBatchTab"
        :drafts="planningDrafts"
        :shopping-session="shoppingSession"
        :preparation-session="preparationSession"
        :start-session="startSession"
        :hop-writes="hopWrites"
        :recipe-creation="
          screen.batchId
            ? navigation.recipeCreation(screen.batchId, current.key, openCreatedRecipe)
            : undefined
        "
        :deletion="navigation.deletion(screen)"
        :can-back="current.canBack"
        @back="back()"
        @catalog="returnToCatalog"
        @open-brew="openBrew"
        @open-completed-report="openCompletedReport"
        @open-journal="(batchId) => openObject({ name: 'journal', batchId })"
      />
      <BrewScreen
        v-else-if="screen.name === 'brew' || screen.name === 'journal'"
        ref="active"
        :key="current.key"
        :batch-id="screen.batchId"
        :journal="screen.name === 'journal'"
        :initial-state="brewSeed(screen)"
        :note-position="notePosition"
        :recipe-name="screen.name === 'brew' ? screen.recipeName : undefined"
        :can-back="current.canBack"
        @back="back()"
        @open-journal="(batchId) => openObject({ name: 'journal', batchId })"
        @open-report="openBrewReport"
      />
      <BrewReportScreen
        v-else-if="screen.name === 'report'"
        :key="`${current.key}:${screen.batchId}`"
        :batch-id="screen.batchId"
        :recipe-name="screen.recipeName"
        :initial-snapshot="reportSeed(screen)"
        :exporting="exporting"
        :show-export="showExport"
        :can-back="current.canBack"
        :can-open-batch="Boolean(screen.recipeId)"
        @back="back()"
        @open-journal="
          screen.name === 'report' && openObject({ name: 'journal', batchId: screen.batchId })
        "
        @open-batch="openReportBatch"
      />
    </div>
    <Teleport
      v-if="fermentationOwner && fermentationOwner.batchId === fermentationBatch"
      :key="fermentationOwner.batchId"
      :to="activeFermentationOutlet?.target"
      :disabled="!activeFermentationOutlet"
    >
      <div v-show="activeFermentationOutlet">
        <FermentationPortionList
          :batch-id="fermentationOwner.batchId"
          :anchors="fermentationOwner.anchors"
          :lookup-data="fermentationData"
          :report="fermentationOwner.report"
          :stale="activeFermentationOutlet?.stale"
          :visible="Boolean(activeFermentationOutlet)"
          :on-linked="activeFermentationOutlet?.onLinked"
        />
      </div>
    </Teleport>
    <div v-if="reportExportFailure || opening?.failure" class="screen-errors">
      <ha-alert v-if="reportExportFailure" alert-type="error" role="alert">
        {{ i18n.t("ui.export.completed_batch") }}
        <div>{{ reportExportFailure.message ?? i18n.t("ui.catalog.request_failed") }}</div>
        <code v-if="!reportExportFailure.message">{{ reportExportFailure.path }}</code>
      </ha-alert>
      <ha-alert v-if="opening?.failure" alert-type="error" role="alert">
        {{ opening.failure.message ?? i18n.t("ui.catalog.request_failed") }}
        <code v-if="!opening.failure.message && opening.failure.path !== undefined">{{
          opening.failure.path
        }}</code>
        <ha-button
          appearance="plain"
          :disabled.prop="opening.reading"
          :loading.prop="opening.reading && showOpening"
          :aria-busy="opening.reading"
          @click="openDestination(opening.destination)"
        >
          {{ i18n.t("ui.actions.retry") }}
        </ha-button>
      </ha-alert>
    </div>
  </div>
</template>

<style scoped>
.panel {
  box-sizing: border-box;
  min-block-size: calc(100dvh - var(--header-height, 56px));
  display: grid;
  grid-template-areas: "warning" "screen" "errors";
  grid-template-rows: auto 1fr auto;
  grid-template-columns: minmax(0, 1fr);
}
.panel :deep(ha-card.card.initial) {
  min-block-size: 0;
}
.panel > .interrupted-write {
  grid-area: warning;
}
.panel > .screen {
  grid-area: screen;
}
.panel > .screen-errors {
  grid-area: errors;
}
.panel > .screen,
.panel :deep(.screen-region) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
</style>
