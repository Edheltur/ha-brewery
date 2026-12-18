<script setup lang="ts">
import { fermentationStatus, useFermentations } from "./fermentation-data";
import { computed, onActivated, onDeactivated, ref, useId, useTemplateRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import type { Commands } from "../websocket/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { colorSwatch } from "../recipe-color";
import CatalogReadError from "./catalog-read-error.vue";
import RecipeGlass from "./recipe-glass.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import { useCatalogLists } from "./use-catalog-lists";

defineProps<{ deleteUncertain: boolean }>();
const emit = defineEmits<{
  import: [];
  open: [id: string];
  openBatch: [recipeId: string, batchId: string];
}>();
const { hass, i18n } = useRecipeScreenUi();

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
} = useCatalogLists(hass, active);

const descriptionId = useId();
const catalog = useTemplateRef<HTMLElement>("catalog");
const subscriptionError = useTemplateRef<HTMLElement>("subscriptionError");
const sources = [recipes, batches, recipeFailure, batchFailure, subscriptionFailure] as const;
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
    const target = adjacent ?? saved.region.querySelector<HTMLElement>(":scope h2, :scope h3");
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
      :requires="['lists']"
      :title="i18n.t('ui.catalog.title')"
      focusable-title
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
      <div v-if="subscriptionFailure" ref="subscriptionError">
        <CatalogReadError
          :failure="subscriptionFailure"
          :fallback="i18n.t('ui.catalog.subscription_failed')"
          :stale="recipesRead || batchesRead ? i18n.t('ui.catalog.list_stale') : undefined"
          :retry="i18n.t('ui.actions.retry')"
          :blocked="!connected || starting"
          @retry="retry()"
        />
      </div>
      <ha-button
        v-if="hass?.user?.is_admin"
        appearance="filled"
        variant="brand"
        @click="emit('import')"
        >{{ i18n.t("ui.catalog.import_file") }}</ha-button
      >
      <section
        :aria-label="i18n.t('ui.catalog.recipes')"
        :aria-busy="recipesLoading"
        class="catalog-region"
      >
        <h3 tabindex="-1">{{ i18n.t("ui.catalog.recipes") }}</h3>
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
        <p v-else-if="recipesRead">{{ i18n.t("ui.card.recipe_count", { count: 0 }) }}</p>
      </section>
      <section
        :aria-label="i18n.t('ui.catalog.batches')"
        :aria-busy="batchesLoading"
        class="catalog-region"
      >
        <h3 tabindex="-1">{{ i18n.t("ui.catalog.batches") }}</h3>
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
        <p v-else-if="batchesRead">{{ i18n.t("ui.catalog.batches_empty") }}</p>
      </section>
    </RecipeScreen>
  </div>
</template>

<style scoped>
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
