<script setup lang="ts">
import { computed, onActivated, onDeactivated, ref, shallowRef, watch } from "vue";
import { useHaComponents } from "../ha-components";
import { catalogError, recipeCatalog } from "../recipe-catalog-api";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const emit = defineEmits<{ import: []; open: [id: string] }>();
const { hass, i18n, button } = useRecipeScreenUi();
const { has } = useHaComponents(["ha-list-base", "ha-list-item-button"]);
const catalogList = computed(() => has("ha-list-base") && has("ha-list-item-button"));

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
    const failure = await catalogError(hass.value, error);
    if (load.value === request) load.value = { phase: "failed", failure };
  }
}
</script>

<template>
  <RecipeScreen
    :title="i18n.t('ui.catalog.title')"
    :pending="load.phase === 'loading'"
    :failure="load.phase === 'failed' ? load.failure : undefined"
  >
    <component
      :is="button"
      v-if="hass?.user?.is_admin"
      appearance="filled"
      variant="brand"
      @click="emit('import')"
      >{{ i18n.t("ui.catalog.import_file") }}</component
    >
    <component
      :is="button"
      appearance="plain"
      :disabled="load.phase === 'loading'"
      @click="refresh"
    >
      {{ i18n.t("ui.actions.refresh") }}
    </component>
    <component
      :is="catalogList ? 'ha-list-base' : 'div'"
      v-if="recipes.length"
      class="recipes"
      :aria-label="i18n.t('ui.catalog.recipes')"
    >
      <component
        :is="catalogList ? 'ha-list-item-button' : 'button'"
        v-for="{ recipe: entry } in recipes"
        :key="entry.id"
        @click="emit('open', entry.id)"
      >
        <span :slot.attr="'headline'">{{ entry.beerjson.name }}</span>
        <span v-if="entry.beerjson.style" :slot.attr="'supporting-text'">{{
          entry.beerjson.style.name
        }}</span>
        <span v-if="catalogList" :slot.attr="'end'" aria-hidden="true">›</span>
      </component>
    </component>
    <p v-else-if="load.phase === 'idle'">{{ i18n.t("ui.card.recipe_count", { count: 0 }) }}</p>
  </RecipeScreen>
</template>

<style scoped>
.recipes {
  margin-block: 12px;
}
.recipes button,
.recipes span {
  display: block;
}
.recipes button {
  width: 100%;
  text-align: start;
}
</style>
