<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onScopeDispose,
  provide,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
  type Ref,
} from "vue";
import { useStore } from "@nanostores/vue";
import { onSet } from "nanostores";
import type { StartBrewSession } from "./screens/start-brew-draft";
import type { ShoppingSession } from "./screens/shopping-draft";
import type { PlanningDrafts } from "./planning-draft";
import { useDelayedPending } from "./screens/use-delayed-pending";
import type { CardNavigation, Screen } from "./card-navigation";
import { useCardScroll } from "./card-scroll";
import { missingBatchRoute } from "./card-navigation-context";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "./websocket/home-assistant";
import type { Commands, RecipeResult } from "./websocket/models.jsonschema";
import { recipeCatalog } from "./recipe-catalog-api";
import BrewReportScreen from "./screens/brew-report-screen.vue";
import BrewScreen from "./screens/brew-screen.vue";
import BatchPlanning from "./screens/batch-planning.vue";
import RecipeCatalog from "./screens/recipe-catalog.vue";
import CurrentBrew from "./screens/current-brew.vue";
import RecipeDetails from "./screens/recipe-details.vue";
import RecipeImport from "./screens/recipe-import.vue";
import { provideRecipeScreenUi, type CatalogFailure } from "./screens/recipe-screen-ui";

const props = defineProps<{
  hass?: HomeAssistant;
  client?: Ref<HomeAssistant | undefined>;
  attached?: Ref<boolean>;
  navigation: CardNavigation;
  back: () => void;
  currentBrew?: boolean;
  inView?: () => boolean;
  scrollHost?: HTMLElement;
  panelScroll?: boolean;
  planningDrafts?: PlanningDrafts;
  shoppingSession?: ShoppingSession;
  startSession?: StartBrewSession;
}>();
const { navigation } = props;
const current = useStore(navigation.state);
const needsReview = useStore(navigation.needsReview);
const attached = () => props.attached?.value ?? true;
const hass = computed(() => (props.client ? props.client.value : props.hass));
const { i18n } = provideRecipeScreenUi(
  () => hass.value,
  attached,
  () => {
    const { entries, cursor } = current.value;
    const previous = entries[cursor - 1]?.screen.name;
    if (previous === "catalog" && props.currentBrew) return "active_brews";
    return previous;
  },
);
const missingBatch = ref(false);
const screen = computed(() => current.value.screen);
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
watch([() => current.value.key, screen], () => restoreScroll(), { flush: "post" });
const active = useTemplateRef<{ pending: boolean }>("active");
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
type ReadTarget = Extract<Screen, { name: "recipe" | "planning" }>;
type Opening = { target: ReadTarget; reading: boolean; failure?: CatalogFailure };
const opening = shallowRef<Opening>();
const showOpening = useDelayedPending(() => opening.value?.reading === true);
let seed:
  | { screen: ReadTarget; recipe: RecipeResult }
  | { screen: ReadTarget; planning: PlanningRead }
  | undefined;
const recipeSeed = (target: Screen) =>
  seed?.screen === target && "recipe" in seed ? seed.recipe : undefined;
const planningSeed = (target: Screen) =>
  seed?.screen === target && "planning" in seed ? seed.planning : undefined;

watch(
  [screen, () => hass.value?.user?.is_admin],
  () => {
    opening.value = undefined;
    if (seed?.screen !== screen.value) seed = undefined;
  },
  { flush: "sync" },
);
watch(
  [() => hass.value?.connection, attached],
  ([connection, connected], [previous], onCleanup) => {
    let resume: ReadTarget | undefined;
    const disconnected = () => {
      if (opening.value?.reading) {
        resume = opening.value.target;
        opening.value = undefined;
      }
    };
    const ready = () => {
      const target = resume;
      resume = undefined;
      if (target && !opening.value) void openObject(target);
    };
    if (!connected || connection !== previous) disconnected();
    if (!connected) return;
    if (connection !== previous && connection?.connected !== false) ready();
    connection?.addEventListener("disconnected", disconnected);
    connection?.addEventListener("ready", ready);
    const stop = watch([screen, () => hass.value?.user?.is_admin], () => (resume = undefined), {
      flush: "sync",
    });
    onCleanup(() => {
      stop();
      connection?.removeEventListener("disconnected", disconnected);
      connection?.removeEventListener("ready", ready);
    });
  },
  { immediate: true, flush: "sync" },
);
onScopeDispose(() => {
  opening.value = undefined;
});

async function openObject(target: ReadTarget) {
  const client = hass.value;
  if (!client || !attached() || !inView() || active.value?.pending) return;
  if (client.connection?.connected === false) return;
  const origin = screen.value;
  const hostWindow = props.scrollHost?.ownerDocument.defaultView ?? window;
  const request = { target, reading: true };
  opening.value = request;
  const valid = () =>
    opening.value === request &&
    screen.value === origin &&
    attached() &&
    inView() &&
    !hostWindow.history.state?.dialog &&
    client.connection?.connected !== false;
  try {
    if (target.name === "recipe") {
      const recipe = await recipeCatalog(client).get(target.id);
      if (!valid()) return;
      seed = { screen: target, recipe };
      navigation.push(target);
    } else {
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
      navigation.openPlanning(target.recipeId, target.batchId, target.reportOnOpen);
      const committed = navigation.state.get().screen;
      if (committed !== origin && committed.name === "planning")
        seed = { screen: committed, planning };
    }
    opening.value = undefined;
  } catch (error) {
    if (!valid()) return;
    const code = wsErrorCode(error);
    if (code === "recipe_not_found" || code === "batch_not_found") {
      opening.value = undefined;
      if (origin.name !== "catalog") returnToCatalog();
      return;
    }
    const failure = await breweryWsError(client, error);
    if (valid()) opening.value = { target, reading: false, failure };
  } finally {
    if (opening.value === request) opening.value = undefined;
  }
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
  navigation.push({ name: "brew", batchId, recipeId, recipeName });
}

function openBrew(batchId: string, recipeName?: string) {
  const origin = navigation.state.get().screen;
  if (!inView() || origin.name !== "planning") return;
  if (origin.reportOnOpen) navigation.replace({ ...origin, reportOnOpen: false }, undefined, true);
  navigation.push({ name: "brew", batchId, recipeId: origin.recipeId, recipeName });
}

function openCompletedReport(batchId: string, recipeName: string | undefined, replace: boolean) {
  const origin = navigation.state.get().screen;
  if (!inView() || origin.name !== "planning") return;
  const report = { name: "report" as const, batchId, recipeId: origin.recipeId, recipeName };
  if (replace) navigation.replace(report);
  else navigation.push(report);
}

function openBrewReport(reason: "manual" | "finished" | "alreadyCompleted") {
  const { screen: origin, entries, cursor } = navigation.state.get();
  if (!inView() || origin.name !== "brew") return;
  const next = entries[cursor + 1]?.screen;
  const hasForwardReport = next?.name === "report" && next.batchId === origin.batchId;
  const report = { ...origin, name: "report" as const };
  if (hasForwardReport && reason === "alreadyCompleted") return;
  if (hasForwardReport || reason === "manual") navigation.push(report, hasForwardReport);
  else navigation.replace(report);
}

provide(missingBatchRoute, leaveMissingBatch);
</script>

<template>
  <ha-alert v-if="needsReview.length && hass?.user?.is_admin" alert-type="warning" role="alert">
    {{ i18n.t("ui.navigation.interrupted_write") }}
    <div v-for="marker in needsReview" :key="JSON.stringify(marker)">
      {{ i18n.t(`ui.navigation.${marker.kind}`) }}
      <ha-button appearance="plain" @click="navigation.acknowledge(marker)">
        {{ i18n.t("ui.navigation.verified") }}
      </ha-button>
    </div>
  </ha-alert>
  <CurrentBrew
    v-if="screen.name === 'catalog' && currentBrew"
    :auto-open="!current.canForward && !missingBatch"
    :panel="panelScroll"
    @open="openCurrentBrew"
  />
  <KeepAlive>
    <RecipeCatalog
      v-if="screen.name === 'catalog' && !currentBrew"
      :delete-uncertain="deleteUncertain"
      :returning-from-import="returningFromImport"
      :panel="panelScroll"
      @import="navigation.push({ name: 'import' })"
      @open="(id) => openObject({ name: 'recipe', id })"
      @open-batch="
        (recipeId, batchId) =>
          openObject({ name: 'planning', recipeId, batchId, reportOnOpen: true })
      "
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
    @reimported="back()"
  />
  <RecipeDetails
    v-else-if="screen.name === 'recipe'"
    ref="active"
    :id="screen.id"
    :initial-recipe="recipeSeed(screen)"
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
    :key="`${current.key}:${screen.batchId ?? ''}`"
    :recipe-id="screen.recipeId"
    :initial-read="planningSeed(screen)"
    :creation="navigation.creation(current.key, screen)"
    :batch-id="screen.batchId"
    :tab="current.context?.tab"
    @tab="navigation.setBatchTab"
    :drafts="planningDrafts"
    :shopping-session="shoppingSession"
    :start-session="startSession"
    :report-on-open="screen.reportOnOpen"
    :recipe-creation="
      screen.batchId ? navigation.recipeCreation(screen.batchId, current.key) : undefined
    "
    :deletion="navigation.deletion(screen)"
    :can-back="current.canBack"
    @back="back()"
    @catalog="returnToCatalog"
    @open-brew="openBrew"
    @open-completed-report="openCompletedReport"
    @open-journal="(batchId) => navigation.push({ name: 'journal', batchId })"
  />
  <BrewScreen
    v-else-if="screen.name === 'brew' || screen.name === 'journal'"
    ref="active"
    :key="current.key"
    :batch-id="screen.batchId"
    :journal="screen.name === 'journal'"
    :recipe-name="screen.name === 'brew' ? screen.recipeName : undefined"
    :can-back="current.canBack"
    @back="back()"
    @open-journal="(batchId) => navigation.push({ name: 'journal', batchId })"
    @open-report="openBrewReport"
  />
  <BrewReportScreen
    v-else-if="screen.name === 'report'"
    :key="`${current.key}:${screen.batchId}`"
    :batch-id="screen.batchId"
    :recipe-name="screen.recipeName"
    :can-back="current.canBack"
    :can-open-batch="Boolean(screen.recipeId)"
    @back="back()"
    @open-journal="
      screen.name === 'report' && navigation.push({ name: 'journal', batchId: screen.batchId })
    "
    @open-batch="
      screen.name === 'report' &&
      screen.recipeId &&
      openObject({ name: 'planning', recipeId: screen.recipeId, batchId: screen.batchId })
    "
  />
  <div v-if="showOpening" role="status">
    <ha-spinner aria-hidden="true" />
    {{ i18n.t("ui.states.loading") }}
  </div>
  <ha-alert v-if="opening?.failure" alert-type="error" role="alert">
    {{ opening.failure.message ?? i18n.t("ui.catalog.request_failed") }}
    <code v-if="!opening.failure.message && opening.failure.path !== undefined">{{
      opening.failure.path
    }}</code>
    <ha-button appearance="plain" @click="openObject(opening.target)">
      {{ i18n.t("ui.actions.retry") }}
    </ha-button>
  </ha-alert>
</template>
