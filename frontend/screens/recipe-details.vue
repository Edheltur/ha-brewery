<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError } from "../websocket/home-assistant";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeShopping from "./recipe-shopping.vue";
import RecipeWater from "./recipe-water.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  id: string;
  canBack: boolean;
  recentBatch?: string;
}>();
const emit = defineEmits<{ back: []; plan: [batchId?: string] }>();
const { hass, i18n } = useRecipeScreenUi();

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const sending = ref(false);
const savingWater = ref(false);
const pending = computed(() => sending.value || savingWater.value);
defineExpose({ pending });
const load = shallowRef<Load>({ phase: "idle" });

watch(
  [() => Boolean(hass.value), () => props.id],
  ([enabled], _, onCleanup) => {
    if (!enabled) return;
    onCleanup(() => (load.value = { phase: "idle" }));
    void loadRecipe();
  },
  { immediate: true, flush: "sync" },
);

async function loadRecipe() {
  const client = hass.value;
  if (!client) return;

  const request = { phase: "loading" } as const;
  load.value = request;
  try {
    const recipe = await recipeCatalog(client).get(props.id);
    if (load.value === request) load.value = { phase: "ready", recipe };
  } catch (error) {
    if (load.value !== request) return;
    const failure = await breweryWsError(hass.value, error);
    if (load.value === request) load.value = { phase: "failed", failure };
  }
}
function waterSaved(result: RecipeResult) {
  if (load.value.phase !== "ready" || result.recipe.id !== props.id) return;
  const previous = load.value.recipe;
  const water = previous.water;
  if (!water) return;
  load.value = {
    phase: "ready",
    recipe: {
      ...previous,
      ...result,
      water: { ...water, targets: result.recipe.target_ions?.values ?? {} },
    },
  };
}
</script>

<template>
  <RecipeScreen
    :requires="['lists', 'expansion']"
    :pending="load.phase === 'loading'"
    :failure="load.phase === 'failed' ? load.failure : undefined"
    :can-back="canBack"
    :back-disabled="pending"
    @back="emit('back')"
  >
    <RecipeIngredients
      v-if="load.phase === 'ready' && hass"
      :recipe="load.recipe.recipe.beerjson"
      :bjcp-style="load.recipe.bjcp_style"
      :style-ranges="load.recipe.style_ranges"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
    />
    <div v-if="load.phase === 'ready'" class="planning-actions">
      <ha-button v-if="hass?.user?.is_admin" @click="emit('plan')">
        {{ i18n.t("ui.planning.create") }}
      </ha-button>
      <ha-button v-if="recentBatch" @click="emit('plan', recentBatch)">
        {{ i18n.t("ui.planning.open_recent") }}
      </ha-button>
    </div>
    <RecipeWater
      v-if="load.phase === 'ready' && load.recipe.water"
      :key="id"
      :recipe-id="id"
      :revision="load.recipe.revision"
      :water="load.recipe.water"
      @saved="waterSaved"
      @sending="savingWater = $event"
    />
    <RecipeShopping
      v-if="load.phase === 'ready'"
      :recipe="load.recipe.recipe.beerjson"
      @sending="sending = $event"
    />
    <template #after-status>
      <ha-button v-if="load.phase === 'failed'" @click="loadRecipe">
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.planning-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-block: 12px;
}
</style>
