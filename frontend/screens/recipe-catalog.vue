<script setup lang="ts">
import { fermentationStatus, useFermentations } from "./fermentation-data";
import {
  computed,
  onActivated,
  onDeactivated,
  ref,
  useId,
  useTemplateRef,
  watch,
  watchPostEffect,
  nextTick,
} from "vue";
import { formatDateTime } from "../date-time-format";
import type { Commands } from "../websocket/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { colorSwatch } from "../recipe-color";
import BreweryEmptyState from "./brewery-empty-state.vue";
import RecipeImportButton from "./recipe-import-button.vue";
import CatalogReadError from "./catalog-read-error.vue";
import RecipeGlass from "./recipe-glass.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";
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
const { hass, i18n, admin, onlineContext } = useRecipeScreenUi();

const active = ref(false);
onActivated(() => (active.value = true));
onDeactivated(() => (active.value = false));

const {
  recipes: { rows: recipes, loading: recipesLoading, failure: recipeFailure, read: recipesRead },
  batches: { rows: batches, loading: batchesLoading, failure: batchFailure, read: batchesRead },
  connected,
  starting,
  subscriptionFailure,
  retry,
} = useCatalogLists(
  hass,
  computed(() => active.value && onlineContext.value),
);

const descriptionId = useId();
const catalog = useTemplateRef<HTMLElement>("catalog");
const subscriptionError = useTemplateRef<HTMLElement>("subscriptionError");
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
  admin,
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
      const target = button ?? catalog.value?.querySelector<HTMLElement>("h2");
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
  focus = { root, host: element, element: inner, region, neighbors };
});

function canRestoreFocus(root: Document | ShadowRoot) {
  if (!active.value || (root.activeElement && root.activeElement !== document.body)) return false;
  return (
    !(root instanceof ShadowRoot) ||
    document.activeElement === document.body ||
    root.host.matches(":focus-within")
  );
}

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
      (saved.region.isConnected ? saved.region.querySelector<HTMLElement>("h2, h3") : undefined) ??
      catalog.value?.querySelector<HTMLElement>("h2, h3");
    target?.focus({ preventScroll: true });
  },
  { flush: "post" },
);

type Recipe = Commands["brewery/recipes/list"]["result"][number];
const quantity = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);

function recipeMetrics(entry: Recipe) {
  const values = [];
  if (entry.ibu) {
    const { value, unit } = entry.ibu;
    values.push(`${quantity.value.number(value, unit, "recipeTarget")} IBU`);
  }
  if (entry.alcohol_by_volume) {
    const { value, unit } = entry.alcohol_by_volume;
    values.push(`${quantity.value.number(value, unit, "recipeTarget")}%`);
  }
  return values;
}

function colorDescription(color: Recipe["color_estimate"]) {
  const t = i18n.value.t;
  if (!color) return t("ui.catalog.color_unknown");
  const amount = quantity.value.quantity(color, "recipeTarget") ?? "";
  return colorSwatch(color)
    ? t("ui.catalog.color_value", { amount })
    : t("ui.catalog.color_unsupported", { amount });
}

const fermentationData = useFermentations(() =>
  batches.value.flatMap((batch) => batch.transfers ?? []),
);
type Batch = Commands["brewery/batches/list"]["result"][number];

function batchStatus(batch: Batch) {
  if (batch.status !== "active") return i18n.value.t(`ui.catalog.batch_${batch.status}`);
  const stage = batch.stage;
  if (!stage) return i18n.value.t("ui.states.unavailable");
  const key = `process.stages.${stage}.title`;
  const label = i18n.value.translateDynamic(key);
  return label === key ? stage : (label ?? stage);
}

function fermentationLine(batch: Batch) {
  const transfers = batch.transfers ?? [];
  const statuses = transfers.map((link) =>
    fermentationStatus(fermentationData.value, link, Date.now() / 1000),
  );
  const t = i18n.value.t;
  if (statuses.length === 1) {
    const [value] = statuses;
    if (value) {
      const status = t(`brew.fermentation.${value.status}`);
      return value.duration == null
        ? status
        : `${status} · ${new Intl.NumberFormat(hass.value?.language, {
            maximumFractionDigits: 2,
          }).format(value.duration / 86400)} ${t("brew.fermentation.days")}`;
    }
  }
  const counts = new Map<(typeof statuses)[number]["status"], number>();
  for (const { status } of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts]
    .map(([status, count]) => `${t(`brew.fermentation.${status}`)}: ${count}`)
    .join(" · ");
}

function batchDate(batch: Batch) {
  return batch.status === "planned" ? batch.planned_at : batch.started_at;
}
</script>

<template>
  <div ref="catalog" class="catalog-region">
    <RecipeScreen
      :requires="batches.length ? ['lists'] : []"
      :pending="starting || recipesLoading || batchesLoading"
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
        icon="mdi:book-open-variant"
        :panel="panel && !deleteUncertain"
        :heading="i18n.t('ui.catalog.recipes_empty')"
        :description="i18n.t('ui.catalog.recipes_empty_description')"
      >
        <RecipeImportButton v-if="admin" primary @click="emit('import')" />
      </BreweryEmptyState>
      <section
        v-else
        :aria-label="i18n.t('ui.catalog.recipes')"
        :aria-busy="recipesLoading"
        class="catalog-region"
      >
        <header class="catalog-heading">
          <h2 tabindex="-1">{{ i18n.t("ui.catalog.recipes") }}</h2>
          <RecipeImportButton v-if="admin && !recipesEmpty" @click="emit('import')" />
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
        <ul v-if="recipes.length" class="recipes">
          <li v-for="(entry, index) in recipes" :key="entry.id">
            <button
              type="button"
              class="recipe-row catalog-row"
              :aria-describedby="`${descriptionId}-${index}`"
              @click="emit('open', entry.id)"
            >
              <RecipeGlass
                :glass="entry.glass"
                :fill="entry.color_estimate && colorSwatch(entry.color_estimate)"
              />
              <span class="recipe-text">
                <span>{{ entry.name }}</span>
                <span v-if="entry.style || entry.ibu || entry.alcohol_by_volume" class="targets">
                  <span v-if="entry.style">{{ entry.style }}</span>
                  <span v-for="(metric, index) in recipeMetrics(entry)" :key="index" class="metric">
                    {{ index || entry.style ? " · " : "" }}{{ metric }}
                  </span>
                </span>
                <span :id="`${descriptionId}-${index}`" hidden>{{
                  colorDescription(entry.color_estimate)
                }}</span>
              </span>
              <span aria-hidden="true">›</span>
            </button>
          </li>
        </ul>
        <BreweryEmptyState
          v-else-if="recipesEmpty"
          section
          icon="mdi:book-open-variant"
          :heading="i18n.t('ui.catalog.recipes_empty')"
          :description="i18n.t('ui.catalog.recipes_empty_description')"
        >
          <RecipeImportButton v-if="admin" primary @click="emit('import')" />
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
        <ha-list-base v-if="batches.length" class="batches">
          <ha-list-item-button
            v-for="batch in batches"
            :key="batch.batch_id"
            class="catalog-row"
            @click="emit('openBatch', batch.recipe_id, batch.batch_id)"
          >
            <span slot="headline">{{ batch.recipe_name }}</span>
            <div slot="supporting-text">
              <time v-if="hass && batchDate(batch)" :datetime="batchDate(batch)">{{
                formatDateTime(batchDate(batch)!, hass)
              }}</time>
              ·
              {{ batchStatus(batch) }}
              <div v-if="batch.transfers?.length" class="fermentation-line">
                {{ fermentationLine(batch) }}
              </div>
            </div>
            <span slot="end" aria-hidden="true">›</span>
          </ha-list-item-button>
        </ha-list-base>
        <BreweryEmptyState
          v-else-if="batchesEmpty"
          section
          icon="mdi:pot-steam-outline"
          :heading="i18n.t('ui.catalog.batches_empty')"
          :description="i18n.t('ui.catalog.batches_empty_description')"
        />
      </section>
    </RecipeScreen>
  </div>
</template>

<style scoped>
.catalog-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
h2 {
  margin: 0;
  font-size: 1.25rem;
}
.catalog-region + .catalog-region {
  margin-block-start: 16px;
}
.recipes,
.batches {
  margin-block: 12px;
}
.recipes {
  padding: 0;
  list-style: none;
}
.recipe-row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-height: 48px;
  width: 100%;
  padding: 4px 8px 4px 0;
  border: 0;
  border-radius: var(--ha-border-radius-sm, 4px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.recipe-row:hover {
  background: var(--secondary-background-color);
}
.recipe-row:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: -2px;
}
.recipe-text {
  min-width: 0;
  overflow-wrap: anywhere;
}
.targets {
  display: block;
  color: var(--secondary-text-color);
  font-size: 0.875em;
}
.metric {
  white-space: nowrap;
}
.batches ha-list-item-button::part(headline),
.batches ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
