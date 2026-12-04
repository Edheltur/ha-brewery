<script setup lang="ts">
import { computed, onActivated, onDeactivated, ref, shallowRef, watch } from "vue";
import type { HomeAssistant } from "../brewery-card";
import { catalogError, recipeCatalog } from "../recipe-catalog-api";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import type { CatalogFailure, RecipeScreenUi } from "./recipe-screen-ui";

const props = defineProps<{ hass?: HomeAssistant; ui: RecipeScreenUi }>();
const emit = defineEmits<{ import: []; open: [id: string] }>();
const { t, button, has } = props.ui;
const catalogList = computed(() => has("ha-list-base") && has("ha-list-item-button"));

type Load = { phase: "idle" | "loading" } | { phase: "failed"; failure: CatalogFailure };

const active = ref(false);
const refresh = ref(0);
const recipes = shallowRef<RecipeResult[]>([]);
const load = shallowRef<Load>({ phase: "idle" });
onActivated(() => (active.value = true));
onDeactivated(() => (active.value = false));

watch(
  [() => active.value && Boolean(props.hass), refresh],
  async ([enabled], _, onCleanup) => {
    const hass = props.hass;
    if (!enabled || !hass) {
      load.value = { phase: "idle" };
      return;
    }
    let current = true;
    onCleanup(() => (current = false));
    load.value = { phase: "loading" };
    try {
      const result = await recipeCatalog(hass).list();
      if (current) {
        recipes.value = result;
        load.value = { phase: "idle" };
      }
    } catch (error) {
      if (!current) return;
      const failure = await catalogError(props.hass, error);
      if (current) load.value = { phase: "failed", failure };
    }
  },
  { flush: "sync" },
);
</script>

<template>
  <RecipeScreen
    :ui="ui"
    :title="t('ui.catalog.title')"
    :pending="load.phase === 'loading'"
    :failure="load.phase === 'failed' ? load.failure : undefined"
  >
    <component
      :is="button"
      v-if="hass?.user?.is_admin"
      appearance="filled"
      variant="brand"
      @click="emit('import')"
      >{{ t("ui.catalog.import_file") }}</component
    >
    <component
      :is="button"
      appearance="plain"
      :disabled="load.phase === 'loading'"
      @click="refresh++"
    >
      {{ t("ui.actions.refresh") }}
    </component>
    <component
      :is="catalogList ? 'ha-list-base' : 'div'"
      v-if="recipes.length"
      class="recipes"
      :aria-label="t('ui.catalog.recipes')"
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
    <p v-else-if="load.phase === 'idle'">{{ t("ui.card.recipe_count", { count: 0 }) }}</p>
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
