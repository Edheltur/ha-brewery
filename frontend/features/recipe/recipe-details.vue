<script setup lang="ts">
import RecipeHeading from "../recipe/recipe-heading.vue";
import { computed, inject, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";
import { recipeCatalog } from "../catalog/recipe-catalog-api";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../websocket/home-assistant";
import type { CardDeletion, ReimportTarget } from "../catalog/write-operations";
import { actionFocusAvailable, restoreDeletionFocus } from "../../shared/ha/ha-confirm-deletion";
import { useDeletion } from "../catalog/use-deletion";
import MoreActions from "../../shared/components/more-actions.vue";
import RecipeNotes from "./recipe-notes.vue";
import RecipeDiagnostics from "./recipe-diagnostics.vue";
import RecipeIngredients from "./recipe-ingredients.vue";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import { waterWritesKey } from "../water/water-write";
import RecipeWater from "../water/recipe-water.vue";
import RecipeExportActions from "./recipe-export-actions.vue";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  id: string;
  initialRecipe?: RecipeResult;
  returnFocus?: boolean;
  canBack: boolean;
  deletion: CardDeletion;
}>();
const emit = defineEmits<{
  back: [];
  plan: [];
  catalog: [uncertain?: boolean];
  reimport: [target: ReimportTarget];
  returnFocusDone: [];
}>();
const { opening, hass, i18n, language, numberFormat, onlineContext } = useRecipeScreenUi();

type Load =
  | { phase: "idle" | "loading" }
  | { phase: "ready"; recipe: RecipeResult }
  | { phase: "failed"; failure: CatalogFailure };

const savingWater = ref(false);
const readVersion = ref(0);
const exporter = useTemplateRef<{ pending: boolean }>("exporter");
const exportPending = computed(() => Boolean(exporter.value?.pending));
const exportEpoch = ref(0);
const waterWrites = inject(waterWritesKey)!;
const waterLocked = computed(() => waterWrites.has(props.id));
const busy = computed(() => savingWater.value || exportPending.value);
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
const heading = useTemplateRef<HTMLElement>("heading");
const planningBlocked = computed(() =>
  recipe.value?.diagnostics?.some((group) => group.actions?.includes("plan")),
);
function focusHeading() {
  heading.value?.focus({ preventScroll: true });
}
watch(
  heading,
  (element) => {
    if (!element || !props.returnFocus) return;
    focusHeading();
    emit("returnFocusDone");
  },
  { flush: "post" },
);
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
  busy: () => busy.value || waterLocked.value,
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
  if (action === "reimport" && !waterLocked.value && hass.value?.user) {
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
    readVersion.value++;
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
</script>

<template>
  <RecipeScreen
    :requires="['lists', 'dropdown', 'expansion']"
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
    <template v-if="displayed && displayed.recipe.beerjson.name" #heading>
      <RecipeHeading
        :glass="displayed.glass"
        :carbonated="displayed.carbonated"
        :color="displayed.recipe.beerjson.color_estimate"
        ><h2 ref="heading" tabindex="-1">{{ displayed.recipe.beerjson.name }}</h2></RecipeHeading
      >
    </template>
    <RecipeIngredients
      v-if="displayed"
      :recipe="displayed.recipe.beerjson"
      :recipe-id="id"
      :normalized-ingredients="displayed.normalized_ingredients"
      :hass="hass"
      :bjcp-style="displayed.bjcp_style"
      :original-style-name="
        displayed.bjcp_style?.family === 'mead' ? displayed.recipe.beerjson.style?.name : undefined
      "
      :style-ranges="displayed.style_ranges"
      diagnostics-own-style-warnings
      :language="language"
      :number-format="numberFormat"
      :i18n="i18n"
    >
      <template #after-targets>
        <RecipeDiagnostics
          :key="id"
          :diagnostics="displayed.diagnostics"
          :i18n="i18n"
          :language="language"
          :number-format="numberFormat"
          @focused-panel-removed="focusHeading"
        />
        <p
          v-if="recipe && displayed.diagnostics === undefined"
          role="status"
          class="diagnostics-unavailable"
        >
          {{ i18n.t("recipe.diagnostics.unavailable") }}
        </p>
      </template>
    </RecipeIngredients>
    <RecipeWater
      v-if="displayed?.water"
      :key="id"
      :recipe-id="id"
      :writes="waterWrites"
      :revision="displayed.revision"
      :stale="!recipe"
      :read-version="readVersion"
      :reading="load.phase === 'loading'"
      :water="displayed.water"
      :extract="displayed.recipe.beerjson.type === 'extract'"
      :blocked="deletePending || confirming || exportPending"
      :refresh="() => void loadRecipe(hass)"
      @sending="savingWater = $event"
    />
    <RecipeNotes v-if="displayed" :key="id" :recipe="displayed.recipe.beerjson" :i18n="i18n" />
    <RecipeExportActions
      v-if="displayed"
      ref="exporter"
      :key="exportEpoch"
      source="recipe"
      :id="id"
      :disabled="!recipe || savingWater || deletePending || confirming"
    >
      <template #actions="{ download }">
        <div class="planning-actions">
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            v-if="hass?.user"
            appearance="filled"
            variant="brand"
            :disabled="!recipe || pending || waterLocked || planningBlocked"
            :accessibleLabel.prop="
              planningBlocked
                ? i18n.t('ui.planning.create') +
                  '. ' +
                  i18n.t('recipe.diagnostics.detail_unsupported_mash')
                : undefined
            "
            :loading.prop="opening?.name === 'planning'"
            @click="emit('plan')"
          >
            {{ i18n.t("ui.planning.create") }}
          </ha-button>
          <MoreActions
            :disabled="!recipe || pending || confirming"
            :pending="exportPending"
            @select="(action, trigger) => selectMoreAction(action, trigger, download)"
          >
            <ha-dropdown-item
              v-if="hass?.user"
              value="reimport"
              :disabled="!recipe || pending || confirming || waterLocked"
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
                :disabled="!recipe || pending || confirming || waterLocked || dialog !== 'ready'"
              >
                <ha-icon slot="icon" icon="mdi:delete" aria-hidden="true" />
                {{ i18n.t("ui.deletion.recipe") }}
              </ha-dropdown-item>
            </template>
          </MoreActions>
          <p v-if="planningBlocked" class="planning-limit">
            {{ i18n.t("recipe.diagnostics.detail_unsupported_mash") }}
          </p>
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
.planning-limit {
  grid-column: 1 / -1;
  margin: 0;
}
.diagnostics-unavailable {
  color: var(--secondary-text-color, inherit);
}
</style>
