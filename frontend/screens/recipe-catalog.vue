<script setup lang="ts">
import { fermentationStatus, useFermentations } from "./fermentation-data";
import { onActivated, onDeactivated, ref, useTemplateRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import type { Commands } from "../websocket/models.jsonschema";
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
  recipes: { rows: recipes, load, read: recipesRead },
  batches: { rows: batches, load: batchLoad, read: batchesRead },
  refresh,
} = useCatalogLists(hass, active);

const refreshButton = useTemplateRef<HTMLElement>("refreshButton");
const recipeList = useTemplateRef<HTMLElement>("recipeList");
const batchList = useTemplateRef<HTMLElement>("batchList");
let focus: { root: Document | ShadowRoot; element: HTMLElement } | undefined;

watch([recipes, batches], () => {
  focus = undefined;
  const root = (recipeList.value ?? batchList.value)?.getRootNode();
  if (!(root instanceof ShadowRoot || root instanceof Document)) return;
  let element = root.activeElement;
  if (!recipeList.value?.contains(element) && !batchList.value?.contains(element)) return;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (element instanceof HTMLElement) focus = { root, element };
});

watch(
  [recipes, batches],
  () => {
    if (
      active.value &&
      focus &&
      (!focus.root.activeElement || focus.root.activeElement === document.body)
    ) {
      // Reordering a keyed row can blur its native HA button.
      const target = focus.element.isConnected ? focus.element : refreshButton.value;
      target?.focus({ preventScroll: true });
    }
    focus = undefined;
  },
  { flush: "post" },
);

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
  <RecipeScreen
    :requires="['lists']"
    :title="i18n.t('ui.catalog.title')"
    :pending="load.phase === 'loading'"
    :initial-pending="
      !recipesRead && !batchesRead && (load.phase === 'loading' || batchLoad.phase === 'loading')
    "
    :scroll-ready="recipesRead && batchesRead"
    :retain-content="recipesRead || batchesRead"
    :failure="load.phase === 'failed' ? load.failure : undefined"
  >
    <ha-alert v-if="deleteUncertain" alert-type="error" role="alert">
      {{ i18n.t("ui.deletion.absent") }}
    </ha-alert>
    <ha-button
      v-if="hass?.user?.is_admin"
      appearance="filled"
      variant="brand"
      @click="emit('import')"
      >{{ i18n.t("ui.catalog.import_file") }}</ha-button
    >
    <ha-button ref="refreshButton" appearance="plain" @click="refresh">
      {{ i18n.t("ui.actions.refresh") }}
    </ha-button>
    <ha-list-base
      v-if="recipes.length"
      ref="recipeList"
      class="recipes"
      :aria-label="i18n.t('ui.catalog.recipes')"
    >
      <ha-list-item-button v-for="entry in recipes" :key="entry.id" @click="emit('open', entry.id)">
        <span slot="headline">{{ entry.name }}</span>
        <span v-if="entry.style" slot="supporting-text">{{ entry.style }}</span>
        <span slot="end" aria-hidden="true">›</span>
      </ha-list-item-button>
    </ha-list-base>
    <p v-else-if="load.phase === 'idle'">{{ i18n.t("ui.card.recipe_count", { count: 0 }) }}</p>
    <section :aria-label="i18n.t('ui.catalog.batches')" :aria-busy="batchLoad.phase === 'loading'">
      <h3>{{ i18n.t("ui.catalog.batches") }}</h3>
      <p v-if="batchLoad.phase === 'loading'" role="status">{{ i18n.t("ui.states.loading") }}</p>
      <ha-alert v-else-if="batchLoad.phase === 'failed'" alert-type="error" role="alert">
        {{ batchLoad.failure.message ?? i18n.t("ui.catalog.batches_failed") }}
      </ha-alert>
      <ha-list-base v-if="batches.length" ref="batchList" class="batches">
        <ha-list-item-button
          v-for="batch in batches"
          :key="batch.batch_id"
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
      <p v-else-if="batchLoad.phase === 'idle'">{{ i18n.t("ui.catalog.batches_empty") }}</p>
    </section>
  </RecipeScreen>
</template>

<style scoped>
.recipes,
.batches {
  margin-block: 12px;
}
.batches ha-list-item-button::part(headline),
.batches ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
