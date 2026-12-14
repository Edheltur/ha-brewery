<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError, callBreweryWS, wsErrorCode } from "../websocket/home-assistant";
import type { CardDeletion, ReimportTarget } from "../card-navigation";
import { deleteIcon, useDeletion } from "./use-deletion";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import RecipeShopping from "./recipe-shopping.vue";
import RecipeWater from "./recipe-water.vue";
import RecipeExportActions from "./recipe-export-actions.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  id: string;
  canBack: boolean;
  deletion: CardDeletion;
}>();
const emit = defineEmits<{
  back: [];
  plan: [];
  catalog: [uncertain?: boolean];
  reimport: [target: ReimportTarget];
}>();
const { hass, i18n } = useRecipeScreenUi();

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const sending = ref(false);
const savingWater = ref(false);
const exportPending = ref(false);
const busy = computed(() => sending.value || savingWater.value || exportPending.value);
const pending = computed(() => busy.value || deletePending.value);
defineExpose({ pending });
const load = shallowRef<Load>({ phase: "idle" });
const recipe = computed(() => (load.value.phase === "ready" ? load.value.recipe : undefined));
const {
  ask,
  components: dialog,
  confirming,
  failure: deleteFailure,
  pending: deletePending,
  uncertain,
  leave: leaveAfterMissing,
} = useDeletion({
  operation: props.deletion,
  kind: "recipe",
  available: () => Boolean(recipe.value),
  busy: () => busy.value,
  refresh: async (client) => {
    try {
      load.value = { phase: "ready", recipe: await recipeCatalog(client).get(props.id) };
    } catch (error) {
      load.value = { phase: "failed", failure: await breweryWsError(client, error) };
      throw error;
    }
  },
  leave: (uncertain) => emit("catalog", uncertain),
});

function askDelete(event: MouseEvent) {
  const current = recipe.value;
  if (!current) return;
  ask(
    event,
    i18n.value.t("ui.deletion.recipe_prompt", { name: current.recipe.beerjson.name }),
    (client) =>
      callBreweryWS(client, {
        type: "brewery/recipes/delete",
        recipe_id: current.recipe.id,
        expected_revision: current.revision,
      }),
  );
}

watch(
  [() => Boolean(hass.value), () => hass.value?.connection, () => props.id],
  ([enabled, connection], _, onCleanup) => {
    if (!enabled) return;
    const invalidate = () => (load.value = { phase: "idle" });
    const read = () => {
      if (!deletePending.value) void loadRecipe();
    };
    connection?.addEventListener("ready", read);
    connection?.addEventListener("disconnected", invalidate);
    onCleanup(() => {
      connection?.removeEventListener("ready", read);
      connection?.removeEventListener("disconnected", invalidate);
      invalidate();
    });
    read();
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
    if (wsErrorCode(error) === "recipe_not_found") {
      leaveAfterMissing();
      return;
    }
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
    :title="recipe?.recipe.beerjson.name"
    :pending="load.phase === 'loading' || deletePending"
    :block-actions="deletePending"
    :failure="deleteFailure ?? (load.phase === 'failed' ? load.failure : undefined)"
    :can-back="canBack"
    :back-disabled="pending"
    @back="emit('back')"
  >
    <template #heading-action>
      <ha-icon-button
        v-if="recipe && hass?.user?.is_admin"
        :label="i18n.t('ui.deletion.recipe')"
        :path="deleteIcon"
        :disabled="pending || confirming || dialog !== 'ready'"
        @click="askDelete"
      />
    </template>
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
      <ha-button v-if="hass?.user?.is_admin" :disabled="pending" @click="emit('plan')">
        {{ i18n.t("ui.planning.create") }}
      </ha-button>
      <ha-button
        v-if="hass?.user?.is_admin && recipe"
        :disabled="pending || confirming"
        @click="
          emit('reimport', { id, name: recipe.recipe.beerjson.name, revision: recipe.revision })
        "
      >
        {{ i18n.t("recipe.actions.reimport_recipe") }}
      </ha-button>
    </div>
    <RecipeExportActions
      v-if="recipe"
      source="recipe"
      :id="id"
      :disabled="sending || savingWater || deletePending || confirming"
      @pending="exportPending = $event"
    />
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
      <ha-alert v-if="uncertain" alert-type="error" role="alert">
        {{ i18n.t("ui.deletion.uncertain") }}
      </ha-alert>
      <ha-alert v-if="dialog === 'error'" alert-type="error" role="alert">
        {{ i18n.t("ui.states.component_unavailable") }}
      </ha-alert>
      <ha-button v-if="load.phase === 'failed'" :disabled="pending" @click="loadRecipe">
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
