<script setup lang="ts">
import { formatFermentationDuration } from "../fermentation/fermentation-duration";
import { fermentationStatus, useFermentations } from "../fermentation/fermentation-data";
import {
  computed,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  ref,
  useTemplateRef,
  watch,
  watchPostEffect,
  nextTick,
} from "vue";
import BatchCalendar from "../planning/overview/batch-calendar.vue";
import { batchDate } from "../planning/overview/batch-calendar";
import type { Commands } from "../../websocket/models.jsonschema";
import { createCalendarDateFormatter } from "../../shared/formatting/date-time-format";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { colorSwatch } from "../recipe/recipe-color";
import BreweryEmptyState from "../../shared/components/brewery-empty-state.vue";
import RecipeImportButton from "./recipe-import-button.vue";
import CatalogReadError from "./catalog-read-error.vue";
import { recipeMetrics, colorDescription } from "../recipe/recipe-heading";
import RecipeGlass from "../recipe/recipe-glass.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { useCatalogLists } from "./use-catalog-lists";

const props = defineProps<{
  deleteUncertain: boolean;
  panel?: boolean;
  returningFromImport?: boolean;
}>();
const emit = defineEmits<{
  import: [];
  open: [id: string];
  openBatch: [recipeId: string, batchId: string];
}>();
const { opening, hass, i18n, canBrew, onlineContext } = useRecipeScreenUi();

const active = ref(false);
onActivated(() => (active.value = true));
onDeactivated(() => (active.value = false));

const {
  recipes: { rows: recipes, loading: recipesLoading, failure: recipeFailure, read: recipesRead },
  batches: {
    rows: batches,
    timeZone: batchTimeZone,
    loading: batchesLoading,
    failure: batchFailure,
    read: batchesRead,
  },
  connected,
  starting,
  subscriptionFailure,
  retry,
} = useCatalogLists(
  hass,
  computed(() => active.value && onlineContext.value),
);

const batchLanguage = computed(() => hass.value?.language);
const batchTimeFormat = computed(() => hass.value?.locale?.time_format);
const batchDateZone = computed(() => batchTimeZone.value ?? hass.value?.config?.time_zone ?? "UTC");
const batchCalendarDate = computed(() => createCalendarDateFormatter(batchDateZone.value));
const batchDateNow = computed<number | undefined>((previous) => {
  // Check for a new local day on HA updates, once for the whole catalog.
  if (!hass.value) return undefined;
  const now = Date.now();
  const { format } = batchCalendarDate.value;
  return previous !== undefined && format(previous) === format(now) ? previous : now;
});

const catalog = useTemplateRef<HTMLElement>("catalog");
const subscriptionError = useTemplateRef<HTMLElement>("subscriptionError");
const recipesHeading = useTemplateRef<HTMLElement>("recipesHeading");
const emptyCatalog = useTemplateRef<InstanceType<typeof BreweryEmptyState>>("emptyCatalog");
const recipesEmpty = computed(
  () =>
    connected.value &&
    recipesRead.value &&
    !recipesLoading.value &&
    !starting.value &&
    !subscriptionFailure.value &&
    !recipeFailure.value &&
    !recipes.value.length,
);
const batchesEmpty = computed(
  () =>
    connected.value &&
    batchesRead.value &&
    !batchesLoading.value &&
    !starting.value &&
    !subscriptionFailure.value &&
    !batchFailure.value &&
    !batches.value.length,
);
const empty = computed(() => recipesEmpty.value && batchesEmpty.value);
const sources = [
  recipes,
  batches,
  recipeFailure,
  batchFailure,
  subscriptionFailure,
  recipesEmpty,
  batchesEmpty,
  canBrew,
] as const;

let restoredImport = false;
onDeactivated(() => {
  restoredImport = false;
});
const loadingCatalog = computed(
  () => starting.value || recipesLoading.value || batchesLoading.value,
);
watchPostEffect(() => {
  if (
    !props.returningFromImport ||
    restoredImport ||
    !active.value ||
    loadingCatalog.value ||
    i18n.value.status === "initial"
  )
    return;
  const root = catalog.value?.getRootNode();
  if (!(root instanceof ShadowRoot || root instanceof Document)) return;
  restoredImport = true;
  void focusImport(root);
});

type ImportButton = HTMLElement & { updateComplete?: Promise<unknown> };
function importButton() {
  return catalog.value?.querySelector<ImportButton>(".catalog-import-action");
}
let importFocusRequest = 0;
let importFocusRoot: Document | ShadowRoot | undefined;
onDeactivated(() => {
  importFocusRequest++;
  importFocusRoot = undefined;
});
async function focusImport(root: Document | ShadowRoot) {
  importFocusRoot = root;
  const request = ++importFocusRequest;
  try {
    while (request === importFocusRequest && canRestoreFocus(root)) {
      const button = importButton();
      if (button?.updateComplete) await button.updateComplete;
      await nextTick();
      if (request !== importFocusRequest || !canRestoreFocus(root)) return;
      if (button !== importButton()) continue;
      const target = button ?? catalog.value?.querySelector<HTMLElement>("h2[tabindex]");
      target?.focus({ preventScroll: true });
      return;
    }
  } finally {
    if (request === importFocusRequest) importFocusRoot = undefined;
  }
}
watch(
  sources,
  () => {
    if (importFocusRoot) void focusImport(importFocusRoot);
  },
  { flush: "post" },
);
let focus:
  | {
      root: Document | ShadowRoot;
      host: HTMLElement;
      element: HTMLElement;
      region: HTMLElement;
      sharedRetry: boolean;
      neighbors?: HTMLElement[];
    }
  | undefined;

watch(sources, () => {
  focus = undefined;
  const root = catalog.value?.getRootNode();
  if (!(root instanceof ShadowRoot || root instanceof Document)) return;
  const element = root.activeElement;
  if (!(element instanceof HTMLElement) || !catalog.value?.contains(element)) return;
  const region = element.closest<HTMLElement>(".catalog-region");
  if (!region) return;
  const rows = [...region.querySelectorAll<HTMLElement>(".catalog-row")];
  const index = rows.indexOf(element);
  const neighbors =
    index < 0 ? undefined : [...rows.slice(index + 1), ...rows.slice(0, index).reverse()];
  let inner = element;
  while (inner.shadowRoot?.activeElement instanceof HTMLElement)
    inner = inner.shadowRoot.activeElement;
  focus = {
    root,
    host: element,
    element: inner,
    region,
    neighbors,
    sharedRetry: subscriptionError.value?.contains(element) ?? false,
  };
});

function canRestoreFocus(root: Document | ShadowRoot) {
  if (!active.value || (root.activeElement && root.activeElement !== document.body)) return false;
  return (
    !(root instanceof ShadowRoot) ||
    document.activeElement === document.body ||
    root.host.matches(":focus-within")
  );
}

let deferredRetryRoot: Document | ShadowRoot | undefined;
function cancelDeferredRetryFocus() {
  const root = deferredRetryRoot;
  const owner = root instanceof Document ? root : root?.ownerDocument;
  owner?.removeEventListener("focusin", cancelDeferredRetryFocus, true);
  deferredRetryRoot = undefined;
}
onDeactivated(cancelDeferredRetryFocus);
onBeforeUnmount(cancelDeferredRetryFocus);

watch(
  [recipesHeading, emptyCatalog],
  ([heading, emptyState]) => {
    const root = deferredRetryRoot;
    if (!root) return;
    const target =
      heading ??
      (emptyState ? catalog.value?.querySelector<HTMLElement>(".empty-heading") : undefined);
    if (!target?.isConnected) return;
    cancelDeferredRetryFocus();
    if (canRestoreFocus(root)) target.focus({ preventScroll: true });
  },
  { flush: "post" },
);

watch(
  sources,
  async () => {
    const saved = focus;
    focus = undefined;
    if (!saved || !canRestoreFocus(saved.root)) return;

    if (saved.host.isConnected) {
      (saved.element.isConnected ? saved.element : saved.host).focus({ preventScroll: true });
      return;
    }
    if (saved.host.classList.contains("catalog-import-action")) {
      await focusImport(saved.root);
      return;
    }
    if (!saved.neighbors && saved.region !== catalog.value) {
      const retry = subscriptionError.value?.querySelector<
        HTMLElement & { updateComplete?: Promise<unknown> }
      >("ha-button");
      if (retry) {
        // HA renders the button inside its shadow root on the first Lit update.
        if (retry.updateComplete) await retry.updateComplete;
        if (retry.isConnected && canRestoreFocus(saved.root)) retry.focus({ preventScroll: true });
        return;
      }
    }
    const adjacent =
      saved.neighbors &&
      (saved.neighbors.find((row) => saved.region.contains(row)) ??
        saved.region.querySelector<HTMLElement>(".catalog-row"));
    const target =
      adjacent ??
      (saved.region.isConnected
        ? saved.region.querySelector<HTMLElement>("h2[tabindex], h3[tabindex]")
        : undefined) ??
      catalog.value?.querySelector<HTMLElement>("h2[tabindex], h3[tabindex]");
    if (target) {
      target.focus({ preventScroll: true });
    } else if (saved.sharedRetry) {
      // RecipeScreen removes its slot while the first nonempty catalog loads HA lists.
      deferredRetryRoot = saved.root;
      catalog.value?.ownerDocument.addEventListener("focusin", cancelDeferredRetryFocus, true);
    }
  },
  { flush: "post" },
);

const quantity = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);

const fermentationData = useFermentations(() => batches.value.flatMap(batchFermentations));
type Batch = Commands["brewery/batches/list"]["result"][number];

function batchStatus(batch: Batch) {
  if (batch.status !== "active") return i18n.value.t(`ui.catalog.batch_${batch.status}`);
  const stage = batch.stage;
  if (!stage) return i18n.value.t("ui.states.unavailable");
  const key = `process.stages.${stage}.title`;
  const label = i18n.value.translateDynamic(key);
  return label === key ? stage : (label ?? stage);
}

function batchFermentations(batch: Batch) {
  return [...(batch.transfers ?? []), ...(batch.fermenter_preparations ?? [])];
}

function fermentationLine(batch: Batch) {
  const statuses = batchFermentations(batch)
    .map((link) => fermentationStatus(fermentationData.value, link, Date.now() / 1000))
    .filter(({ status }) => status !== "unlinked");
  const t = i18n.value.t;
  if (statuses.length === 1) {
    const [value] = statuses;
    if (value) {
      const status = t(`brew.fermentation.${value.status}`);
      const duration = formatFermentationDuration(value, t);
      return duration === undefined ? status : `${status} · ${duration}`;
    }
  }
  const counts = new Map<(typeof statuses)[number]["status"], number>();
  for (const { status } of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts]
    .map(([status, count]) => `${t(`brew.fermentation.${status}`)}: ${count}`)
    .join(" · ");
}
</script>

<template>
  <div ref="catalog" class="catalog-region" role="region" :aria-label="i18n.t('ui.catalog.title')">
    <RecipeScreen
      :center-content="panel && empty && !deleteUncertain"
      :requires="recipes.length || batches.length ? ['lists'] : []"
      :pending="loadingCatalog"
      :initial-pending="
        !recipesRead &&
        !batchesRead &&
        !subscriptionFailure &&
        !recipeFailure &&
        !batchFailure &&
        (starting || recipesLoading || batchesLoading)
      "
      :scroll-ready="recipesRead && batchesRead"
      :retain-content="recipesRead || batchesRead"
    >
      <ha-alert v-if="deleteUncertain" alert-type="error" role="alert">
        {{ i18n.t("ui.deletion.absent") }}
      </ha-alert>
      <p v-if="!connected && !subscriptionFailure && (recipesRead || batchesRead)" role="status">
        {{ i18n.t("brew.messages.disconnected") }}
      </p>
      <div v-if="subscriptionFailure" ref="subscriptionError">
        <CatalogReadError
          :failure="subscriptionFailure"
          :fallback="
            connected
              ? i18n.t('ui.catalog.subscription_failed')
              : i18n.t('brew.messages.disconnected')
          "
          :stale="recipesRead || batchesRead ? i18n.t('ui.catalog.list_stale') : undefined"
          :retry="i18n.t('ui.actions.retry')"
          :blocked="!connected || starting"
          @retry="retry()"
        />
      </div>
      <BreweryEmptyState
        v-if="empty"
        ref="emptyCatalog"
        icon="mdi:book-open-variant"
        class="catalog-empty"
        :heading="i18n.t('ui.catalog.recipes_empty')"
        :description="canBrew ? i18n.t('ui.catalog.recipes_empty_description') : undefined"
      >
        <RecipeImportButton v-if="canBrew" primary @click="emit('import')" />
      </BreweryEmptyState>
      <section
        v-else
        :aria-label="i18n.t('ui.catalog.recipes')"
        :aria-busy="recipesLoading"
        class="catalog-region"
      >
        <header class="catalog-heading">
          <h2 ref="recipesHeading" tabindex="-1">{{ i18n.t("ui.catalog.recipes") }}</h2>
          <RecipeImportButton v-if="canBrew && !recipesEmpty" @click="emit('import')" />
        </header>
        <CatalogReadError
          v-if="recipeFailure && !subscriptionFailure"
          :failure="recipeFailure"
          :fallback="i18n.t('ui.catalog.request_failed')"
          :stale="recipesRead ? i18n.t('ui.catalog.list_stale') : undefined"
          :retry="i18n.t('ui.actions.retry')"
          :blocked="!connected || starting || recipesLoading"
          @retry="retry('recipes')"
        />
        <ha-list-base
          v-if="recipes.length"
          class="recipes"
          :aria-label="i18n.t('ui.catalog.recipes')"
        >
          <ha-list-item-button
            v-for="entry in recipes"
            :key="entry.id"
            class="catalog-row recipe-row"
            :aria-description="colorDescription(entry.color_estimate, quantity, i18n)"
            @click="emit('open', entry.id)"
          >
            <span slot="start" class="recipe-glass" aria-hidden="true">
              <RecipeGlass
                :glass="entry.glass"
                :carbonated="entry.carbonated"
                :fill="entry.color_estimate && colorSwatch(entry.color_estimate)"
              />
            </span>
            <span slot="headline">{{ entry.name }}</span>
            <span v-if="entry.style || entry.ibu || entry.alcohol_by_volume" slot="supporting-text">
              <span v-if="entry.style">{{ entry.style }}</span>
              <span
                v-for="(metric, index) in recipeMetrics(entry, quantity)"
                :key="index"
                class="metric"
              >
                {{ index || entry.style ? " · " : "" }}{{ metric }}
              </span>
            </span>
            <ha-spinner
              v-if="opening?.name === 'recipe' && opening.id === entry.id"
              slot="end"
              aria-hidden="true"
            />
            <ha-icon v-else slot="end" icon="mdi:chevron-right" aria-hidden="true" />
          </ha-list-item-button>
        </ha-list-base>
        <BreweryEmptyState
          v-else-if="recipesEmpty"
          section
          icon="mdi:book-open-variant"
          :heading="i18n.t('ui.catalog.recipes_empty')"
          :description="canBrew ? i18n.t('ui.catalog.recipes_empty_description') : undefined"
        >
          <RecipeImportButton v-if="canBrew" primary @click="emit('import')" />
        </BreweryEmptyState>
      </section>
      <section
        v-if="!empty"
        :aria-label="i18n.t('ui.catalog.batches')"
        :aria-busy="batchesLoading"
        class="catalog-region"
      >
        <h2 tabindex="-1">{{ i18n.t("ui.catalog.batches") }}</h2>
        <CatalogReadError
          v-if="batchFailure && !subscriptionFailure"
          :failure="batchFailure"
          :fallback="i18n.t('ui.catalog.batches_failed')"
          :stale="batchesRead ? i18n.t('ui.catalog.list_stale') : undefined"
          :retry="i18n.t('ui.actions.retry')"
          :blocked="!connected || starting || batchesLoading"
          @retry="retry('batches')"
        />
        <ha-list-base
          v-if="batches.length"
          class="batches"
          :aria-label="i18n.t('ui.catalog.batches')"
        >
          <ha-list-item-button
            v-for="batch in batches"
            :key="batch.batch_id"
            class="catalog-row"
            @click="emit('openBatch', batch.recipe_id, batch.batch_id)"
          >
            <div slot="headline">
              <BatchCalendar
                :name="batch.recipe_name"
                :date="batchDate(batch)"
                :status="batchStatus(batch)"
                :unavailable="i18n.t('ui.states.no_data')"
                :language="batchLanguage"
                :time-format="batchTimeFormat"
                :time-zone="batchDateZone"
                :now="batchDateNow"
              >
                <div v-if="fermentationLine(batch)" class="fermentation-line">
                  {{ fermentationLine(batch) }}
                </div>
              </BatchCalendar>
            </div>
            <ha-spinner
              v-if="opening?.name === 'planning' && opening.id === batch.batch_id"
              slot="end"
              aria-hidden="true"
            />
            <ha-icon v-else slot="end" icon="mdi:chevron-right" aria-hidden="true" />
          </ha-list-item-button>
        </ha-list-base>
        <BreweryEmptyState
          v-else-if="batchesEmpty"
          section
          icon="mdi:pot-steam-outline"
          :heading="i18n.t('ui.catalog.batches_empty')"
          :description="canBrew ? i18n.t('ui.catalog.batches_empty_description') : undefined"
        />
      </section>
    </RecipeScreen>
  </div>
</template>

<style scoped>
ha-spinner[slot="end"] {
  --ha-spinner-size: 24px;
  flex: none;
}
.catalog-empty {
  flex: 1;
}
.catalog-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ha-space-2, 8px);
}
h2 {
  margin: 0;
  font-size: max(var(--ha-font-size-xl, 20px), var(--ha-font-size-m, 14px));
}
.catalog-region + .catalog-region {
  margin-block-start: var(--ha-space-4, 16px);
}
.recipes,
.batches {
  margin-block: var(--ha-space-3, 12px);
}
.recipe-glass {
  display: flex;
  pointer-events: none;
}
ha-icon[slot="end"] {
  color: var(--secondary-text-color);
  --mdc-icon-size: 24px;
  flex: none;
}
.metric {
  white-space: nowrap;
}
ha-list-item-button::part(headline),
ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
