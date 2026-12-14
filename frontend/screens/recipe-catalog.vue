<script setup lang="ts">
import { onActivated, onDeactivated, ref, shallowRef, watch } from "vue";
import { formatDateTime } from "../date-time-format";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

defineProps<{ deleteUncertain: boolean }>();
const emit = defineEmits<{
  import: [];
  open: [id: string];
  openBatch: [recipeId: string, batchId: string];
}>();
const { hass, i18n } = useRecipeScreenUi();

type Load = { phase: "idle" | "loading" } | { phase: "failed"; failure: CatalogFailure };

const active = ref(false);
const recipes = shallowRef<Commands["brewery/recipes/list"]["result"]>([]);
const load = shallowRef<Load>({ phase: "idle" });
const batches = shallowRef<Commands["brewery/batches/list"]["result"]>([]);
const batchLoad = shallowRef<Load>({ phase: "idle" });
onActivated(() => (active.value = true));
onDeactivated(() => (active.value = false));

watch(
  () => active.value && Boolean(hass.value),
  (enabled, _, onCleanup) => {
    if (!enabled) return;
    onCleanup(() => {
      load.value = { phase: "idle" };
      batchLoad.value = { phase: "idle" };
    });
    refresh();
  },
  { flush: "sync" },
);

function refresh() {
  void loadCatalog(
    load,
    (client) => recipeCatalog(client).list(),
    (result) => (recipes.value = result),
  );
  void loadCatalog(
    batchLoad,
    (client) => callBreweryWS(client, { type: "brewery/batches/list" }),
    (result) => (batches.value = result),
  );
}

async function loadCatalog<T>(
  state: typeof load,
  list: (client: HomeAssistant) => Promise<T>,
  update: (result: T) => void,
) {
  const client = hass.value;
  if (!client || !active.value) return;

  const request = { phase: "loading" } as const;
  state.value = request;
  try {
    const result = await list(client);
    if (state.value === request) {
      update(result);
      state.value = { phase: "idle" };
    }
  } catch (error) {
    if (state.value !== request) return;
    const failure = await breweryWsError(client, error);
    if (state.value === request) state.value = { phase: "failed", failure };
  }
}
</script>

<template>
  <RecipeScreen
    :requires="['lists']"
    :title="i18n.t('ui.catalog.title')"
    :pending="load.phase === 'loading'"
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
    <ha-button
      appearance="plain"
      :disabled="load.phase === 'loading' && batchLoad.phase === 'loading'"
      @click="refresh"
    >
      {{ i18n.t("ui.actions.refresh") }}
    </ha-button>
    <ha-list-base v-if="recipes.length" class="recipes" :aria-label="i18n.t('ui.catalog.recipes')">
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
      <ha-list-base v-else-if="batches.length" class="batches">
        <ha-list-item-button
          v-for="batch in batches"
          :key="batch.batch_id"
          @click="emit('openBatch', batch.recipe_id, batch.batch_id)"
        >
          <span slot="headline">{{ batch.recipe_name }}</span>
          <span slot="supporting-text">
            <time v-if="hass" :datetime="batch.planned_at">{{
              formatDateTime(batch.planned_at, hass)
            }}</time>
            ·
            {{
              i18n.t(
                batch.status !== "planned" ? "ui.planning.started" : "ui.catalog.batch_planned",
              )
            }}
          </span>
          <span slot="end" aria-hidden="true">›</span>
        </ha-list-item-button>
      </ha-list-base>
      <p v-else>{{ i18n.t("ui.catalog.batches_empty") }}</p>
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
