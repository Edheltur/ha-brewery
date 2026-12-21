<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";
import { recipeCatalog } from "../recipe-catalog-api";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../websocket/home-assistant";
import type { CardDeletion, ReimportTarget } from "../card-navigation";
import { actionFocusAvailable, restoreDeletionFocus } from "../ha-confirm-deletion";
import { useDeletion } from "./use-deletion";
import MoreActions from "./more-actions.vue";
import RecipeIngredients from "../recipe-ingredients.vue";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { createShoppingDraft } from "./shopping-draft";
import RecipeShopping from "./recipe-shopping.vue";
import { targetsMgL } from "./water-profile-selection";
import RecipeWater from "./recipe-water.vue";
import RecipeExportActions from "./recipe-export-actions.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  id: string;
  initialRecipe?: RecipeResult;
  canBack: boolean;
  deletion: CardDeletion;
}>();
const emit = defineEmits<{
  back: [];
  plan: [];
  catalog: [uncertain?: boolean];
  reimport: [target: ReimportTarget];
}>();
const { hass, i18n, language, numberFormat, onlineContext } = useRecipeScreenUi();

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const shoppingDraft = createShoppingDraft();
const sending = computed(() => shoppingDraft.value?.sending ?? false);
const savingWater = ref(false);
const exporter = useTemplateRef<{ pending: boolean }>("exporter");
const exportPending = computed(() => Boolean(exporter.value?.pending));
const exportEpoch = ref(0);
const busy = computed(() => sending.value || savingWater.value || exportPending.value);
const pending = computed(() => busy.value || deletePending.value);
defineExpose({ pending });
const load = shallowRef<Load>(
  props.initialRecipe ? { phase: "ready", recipe: props.initialRecipe } : { phase: "idle" },
);
let seeded = Boolean(props.initialRecipe);
const recipe = computed(() => (load.value.phase === "ready" ? load.value.recipe : undefined));
const displayed = computed<RecipeResult | undefined>(
  (previous) => recipe.value ?? (previous?.recipe.id === props.id ? previous : undefined),
);
const shoppingRecipe = computed<RecipeResult | undefined>((previous) => {
  if (recipe.value) return recipe.value;
  // Preserve the editor during reads, while keeping the existing disposal path for an in-flight write.
  return !sending.value && previous?.recipe.id === props.id ? previous : undefined;
});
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
  refresh: loadRecipe,
  leave: (uncertain) => emit("catalog", uncertain),
});

function askDelete(trigger: HTMLElement) {
  const current = recipe.value;
  if (!current) return;
  ask(
    trigger,
    i18n.value.t("ui.deletion.recipe_prompt", { name: current.recipe.beerjson.name }),
    (client) =>
      callBreweryWS(client, {
        type: "brewery/recipes/delete",
        recipe_id: current.recipe.id,
        expected_revision: current.revision,
      }),
  );
}

async function selectMoreAction(
  action: string,
  trigger: HTMLElement,
  download: (isCurrent: () => boolean) => Promise<void>,
) {
  const current = recipe.value;
  if (!current || pending.value || confirming.value) return;
  if (action === "reimport" && hass.value?.user?.is_admin) {
    emit("reimport", {
      id: props.id,
      name: current.recipe.beerjson.name,
      revision: current.revision,
    });
  }
  if (action === "delete") askDelete(trigger);
  if (action === "export") {
    const request = load.value;
    const isCurrent = () => load.value === request && trigger.isConnected;
    await download(isCurrent);
    await nextTick();
    await restoreDeletionFocus(
      trigger,
      () => isCurrent() && !pending.value && !confirming.value && actionFocusAvailable(trigger),
    );
  }
}

watch(
  [onlineContext, () => hass.value?.connection, () => props.id],
  ([enabled, connection], _, onCleanup) => {
    if (!enabled) return;
    const invalidate = () => {
      if (exportPending.value && load.value.phase === "ready") exportEpoch.value++;
      load.value = { phase: "idle" };
    };
    const read = () => {
      if (!deletePending.value) void loadRecipe(hass.value);
    };
    connection?.addEventListener("ready", read);
    connection?.addEventListener("disconnected", invalidate);
    onCleanup(() => {
      connection?.removeEventListener("ready", read);
      connection?.removeEventListener("disconnected", invalidate);
      invalidate();
    });
    if (connection?.connected !== false && !seeded) read();
    seeded = false;
  },
  { immediate: true, flush: "sync" },
);

async function loadRecipe(client?: HomeAssistant, verifying?: () => boolean) {
  if (!client || !onlineContext.value || client.connection?.connected === false) return false;

  const request = { phase: "loading" } as const;
  load.value = request;
  const current = () => load.value === request && onlineContext.value && (verifying?.() ?? true);
  try {
    const recipe = await recipeCatalog(client).get(props.id);
    if (!current()) return false;
    load.value = { phase: "ready", recipe };
  } catch (error) {
    if (!current()) return false;
    if (wsErrorCode(error) === "recipe_not_found") {
      if (verifying) throw error;
      leaveAfterMissing();
      return;
    }
    const failure = await breweryWsError(client, error);
    if (!current()) return false;
    load.value = { phase: "failed", failure };
    if (verifying) throw error;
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
      water: { ...water, targets: targetsMgL(result.recipe.target_ions) },
    },
  };
}
</script>

<template>
  <RecipeScreen
    :requires="['lists', 'expansion', 'dropdown']"
    :title="displayed?.recipe.beerjson.name"
    :initial-pending="load.phase === 'loading' && !displayed"
    :scroll-ready="Boolean(displayed)"
    :pending="load.phase === 'loading' || deletePending"
    :block-actions="deletePending"
    :retain-content="Boolean(displayed)"
    :failure="deleteFailure ?? (load.phase === 'failed' ? load.failure : undefined)"
    :can-back="canBack"
    :back-disabled="pending"
    @back="emit('back')"
  >
    <RecipeIngredients
      v-if="displayed"
      :recipe="displayed.recipe.beerjson"
      :bjcp-style="displayed.bjcp_style"
      :style-ranges="displayed.style_ranges"
      :language="language"
      :number-format="numberFormat"
      :i18n="i18n"
    />
    <RecipeWater
      v-if="displayed?.water"
      :key="id"
      :recipe-id="id"
      :revision="displayed.revision"
      :stale="!recipe"
      :water="displayed.water"
      @saved="waterSaved"
      @sending="savingWater = $event"
    />
    <RecipeShopping
      v-if="shoppingRecipe"
      :recipe="shoppingRecipe.recipe.beerjson"
      v-model:draft="shoppingDraft"
      :source-id="id"
      :stale="!recipe || !hass || hass.connection?.connected === false"
    />
    <RecipeExportActions
      v-if="displayed"
      ref="exporter"
      :key="exportEpoch"
      source="recipe"
      :id="id"
      :disabled="!recipe || sending || savingWater || deletePending || confirming"
    >
      <template #actions="{ download }">
        <div class="planning-actions">
          <ha-button
            v-if="hass?.user?.is_admin"
            appearance="filled"
            variant="brand"
            :disabled="!recipe || pending"
            @click="emit('plan')"
          >
            {{ i18n.t("ui.planning.create") }}
          </ha-button>
          <MoreActions
            :disabled="!recipe || pending || confirming"
            :pending="exportPending"
            delay-pending
            @select="(action, trigger) => selectMoreAction(action, trigger, download)"
          >
            <ha-dropdown-item
              v-if="hass?.user?.is_admin"
              value="reimport"
              :disabled="!recipe || pending || confirming"
            >
              {{ i18n.t("recipe.actions.reimport_recipe") }}
            </ha-dropdown-item>
            <ha-dropdown-item value="export" :disabled="!recipe || pending || confirming">
              {{ i18n.t("ui.export.recipe") }}
            </ha-dropdown-item>
            <template v-if="hass?.user?.is_admin" #danger>
              <ha-dropdown-item
                value="delete"
                variant="danger"
                :disabled="!recipe || pending || confirming || dialog !== 'ready'"
              >
                <ha-icon slot="icon" icon="mdi:delete" aria-hidden="true" />
                {{ i18n.t("ui.deletion.recipe") }}
              </ha-dropdown-item>
            </template>
          </MoreActions>
        </div>
      </template>
    </RecipeExportActions>
    <template #after-status>
      <p v-if="displayed && load.phase === 'failed'" role="status">
        {{ i18n.t("ui.catalog.recipe_stale") }}
      </p>

      <ha-alert v-if="uncertain" alert-type="error" role="alert">
        {{ i18n.t("ui.deletion.uncertain") }}
      </ha-alert>
      <ha-alert v-if="dialog === 'error'" alert-type="error" role="alert">
        {{ i18n.t("ui.states.component_unavailable") }}
      </ha-alert>
      <ha-button v-if="load.phase === 'failed'" :disabled="pending" @click="loadRecipe(hass)">
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.planning-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
}
.planning-actions > ha-button {
  --ha-button-height: 44px;
}
.planning-actions > ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
.planning-actions > ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
}
</style>
