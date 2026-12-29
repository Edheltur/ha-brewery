<script setup lang="ts">
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import ContextMessage from "../../../shared/components/context-message.vue";
import MoreActions from "../../../shared/components/more-actions.vue";
import { vDescribe } from "../../../shared/ha/ha-button-description";
import type { Commands } from "../../../websocket/models.jsonschema";
import { warningDescription } from "../../brew/brew-display";
import type { RecipeCreation } from "../../catalog/write-operations";
import RecipeExportActions from "../../recipe/recipe-export-actions.vue";
import type { useBatchOverview } from "./use-batch-overview";

defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  batchState: ReturnType<typeof useBatchOverview>["batchState"]["value"];
  entry?: "date" | "volumes" | "start";
  exporterRef: ReturnType<typeof useBatchOverview>["setExporter"];
  exportStart?: string;
  recipeCreation?: RecipeCreation;
  exportDisabled: boolean;
  pending: boolean;
  reloadRequired: boolean;
  running: boolean;
  exportPending: boolean;
  menuDisabled: boolean;
  grainOutdated: boolean;
  technologyBlocked: boolean;
  startReasons: readonly Parameters<
    ReturnType<typeof useRecipeScreenUi>["i18n"]["value"]["t"]
  >[0][];
  startDescription: string;
  canStart: boolean;
  canReschedule: boolean;
  canDelete: boolean;
  dialogReady: boolean;
  selectMoreAction: ReturnType<typeof useBatchOverview>["selectMoreAction"];
}>();

const emit = defineEmits<{
  start: [];
  technology: [];
  report: [];
  brew: [];
  scaleOutdated: [unknown];
}>();
const { hass, i18n, opening } = useRecipeScreenUi();
</script>

<template>
  <RecipeExportActions
    :ref="(element) => exporterRef(element as InstanceType<typeof RecipeExportActions> | null)"
    source="batch"
    :id="batch.batch.id"
    :start="exportStart"
    :creation="recipeCreation"
    :completed="batch.completed_brew"
    :disabled="exportDisabled"
    @scale-outdated="emit('scaleOutdated', $event)"
  >
    <template
      #actions="{ download, creationPending, canCreate, openCreation, canOpen, openRecipe }"
    >
      <div v-if="!entry || entry === 'volumes'" class="batch-actions">
        <ContextMessage
          v-if="grainOutdated && batchState === 'planned'"
          class="start-reasons"
          severity="warning"
          code="batch.messages.milling_selection_outdated"
        >
          {{ i18n.t("batch.messages.milling_selection_outdated") }}
        </ContextMessage>
        <ha-button
          v-if="technologyBlocked"
          appearance="plain"
          class="start-reasons"
          @click="emit('technology')"
        >
          {{ i18n.t("ui.planning.technology_unconfirmed") }}
        </ha-button>
        <div
          v-if="batchState === 'planned' && batch.start_form && hass?.user && startReasons.length"
          class="start-reasons"
        >
          <ContextMessage
            v-for="reason in startReasons"
            :key="reason"
            :code="reason"
            severity="warning"
            inline
            quiet
            :description="warningDescription(i18n, i18n.t(reason) ?? '')"
          >
            {{ i18n.t(reason) }}
          </ContextMessage>
        </div>
        <ha-button
          class="brewery-button-wrap brewery-button-wrap-roomy"
          v-if="batchState === 'completed'"
          appearance="filled"
          variant="brand"
          :disabled="pending || reloadRequired"
          :loading.prop="opening?.name === 'report'"
          @click="emit('report')"
        >
          {{ i18n.t("brew.report.title") }}
        </ha-button>
        <ha-button
          class="brewery-button-wrap brewery-button-wrap-roomy"
          v-else-if="batchState === 'active'"
          appearance="filled"
          variant="brand"
          :disabled="pending || reloadRequired"
          :loading.prop="opening?.name === 'brew'"
          @click="emit('brew')"
        >
          {{ i18n.t("brew.actions.open") }}
        </ha-button>
        <ha-button
          class="brewery-button-wrap brewery-button-wrap-roomy"
          v-else-if="batchState === 'planned' && batch.start_form && hass?.user"
          type="button"
          appearance="filled"
          variant="brand"
          :disabled.prop="pending || reloadRequired || !canStart"
          v-describe="startDescription"
          @click="emit('start')"
        >
          {{ i18n.t("ui.planning.start") }}
        </ha-button>
        <MoreActions
          v-if="!entry"
          :disabled="menuDisabled"
          :pending="exportPending || creationPending"
          :opening="
            opening?.name === 'journal' ||
            opening?.name === 'recipe' ||
            (batchState === 'cancelled' && opening?.name === 'report')
          "
          @select="
            (action, trigger) =>
              selectMoreAction(action, trigger, download, openCreation, openRecipe)
          "
        >
          <ha-dropdown-item value="export" :disabled="menuDisabled || running || exportPending">
            {{
              i18n.t(batch.completed_brew ? "ui.export.completed_batch" : "ui.export.batch_plan")
            }}
          </ha-dropdown-item>
          <ha-dropdown-item v-if="canCreate" value="create" :disabled="menuDisabled">{{
            i18n.t("ui.export.create")
          }}</ha-dropdown-item>
          <ha-dropdown-item v-if="canOpen" value="recipe" :disabled="menuDisabled">{{
            i18n.t("ui.export.open_recipe")
          }}</ha-dropdown-item>
          <ha-dropdown-item v-if="canReschedule" value="reschedule" :disabled="menuDisabled">{{
            i18n.t("ui.planning.reschedule")
          }}</ha-dropdown-item>
          <ha-dropdown-item
            v-if="batchState === 'cancelled'"
            value="report"
            :disabled="menuDisabled"
            >{{ i18n.t("brew.report.title") }}</ha-dropdown-item
          >
          <ha-dropdown-item
            v-if="batchState !== 'planned'"
            value="journal"
            :disabled="menuDisabled"
            >{{ i18n.t("brew.actions.open_journal") }}</ha-dropdown-item
          >
          <template v-if="canDelete && hass?.user?.is_admin" #danger>
            <ha-dropdown-item
              value="delete"
              variant="danger"
              :disabled="menuDisabled || !dialogReady"
            >
              <ha-icon slot="icon" icon="mdi:delete" aria-hidden="true" />
              {{ i18n.t("ui.deletion.batch") }}
            </ha-dropdown-item>
          </template>
        </MoreActions>
      </div>
    </template>
  </RecipeExportActions>
</template>

<style scoped>
.batch-actions {
  display: grid;
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
}

.start-reasons {
  grid-column: 1 / -1;
  min-width: 0;
}
</style>
