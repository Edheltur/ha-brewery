<script setup lang="ts">
import { onActivated, onDeactivated, ref, shallowRef, watch } from "vue";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError } from "../websocket/home-assistant";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const emit = defineEmits<{ import: []; open: [id: string] }>();
const { hass, i18n } = useRecipeScreenUi();

type Load = { phase: "idle" | "loading" } | { phase: "failed"; failure: CatalogFailure };

const active = ref(false);
const recipes = shallowRef<RecipeResult[]>([]);
const load = shallowRef<Load>({ phase: "idle" });
onActivated(() => (active.value = true));
onDeactivated(() => (active.value = false));

watch(
  () => active.value && Boolean(hass.value),
  (enabled, _, onCleanup) => {
    if (!enabled) return;
    onCleanup(() => (load.value = { phase: "idle" }));
    void refresh();
  },
  { flush: "sync" },
);

async function refresh() {
  const client = hass.value;
  if (!client || !active.value) return;

  const request = { phase: "loading" } as const;
  load.value = request;
  try {
    const result = await recipeCatalog(client).list();
    if (load.value === request) {
      recipes.value = result;
      load.value = { phase: "idle" };
    }
  } catch (error) {
    if (load.value !== request) return;
    const failure = await breweryWsError(hass.value, error);
    if (load.value === request) load.value = { phase: "failed", failure };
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
    <ha-button
      v-if="hass?.user?.is_admin"
      appearance="filled"
      variant="brand"
      @click="emit('import')"
      >{{ i18n.t("ui.catalog.import_file") }}</ha-button
    >
    <ha-button appearance="plain" :disabled="load.phase === 'loading'" @click="refresh">
      {{ i18n.t("ui.actions.refresh") }}
    </ha-button>
    <ha-list-base v-if="recipes.length" class="recipes" :aria-label="i18n.t('ui.catalog.recipes')">
      <ha-list-item-button
        v-for="{ recipe: entry } in recipes"
        :key="entry.id"
        @click="emit('open', entry.id)"
      >
        <span slot="headline">{{ entry.beerjson.name }}</span>
        <span v-if="entry.beerjson.style" slot="supporting-text">{{
          entry.beerjson.style.name
        }}</span>
        <span slot="end" aria-hidden="true">›</span>
      </ha-list-item-button>
    </ha-list-base>
    <p v-else-if="load.phase === 'idle'">{{ i18n.t("ui.card.recipe_count", { count: 0 }) }}</p>
  </RecipeScreen>
</template>

<style scoped>
.recipes {
  margin-block: 12px;
}
</style>
