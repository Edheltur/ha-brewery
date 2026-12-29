<script setup lang="ts">
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import BatchActionRow from "../batch-action-row.vue";
import MoreActions from "../../../shared/components/more-actions.vue";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { RecipeCreation } from "../../catalog/write-operations";
import RecipeExportActions from "../../recipe/recipe-export-actions.vue";
import type { useBatchOverview } from "./use-batch-overview";

defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  entry?: "date" | "volumes" | "start";
  exporterRef: ReturnType<typeof useBatchOverview>["setExporter"];
  exportStart?: string;
  recipeCreation?: RecipeCreation;
  exportDisabled: boolean;
  running: boolean;
  exportPending: boolean;
  menuDisabled: boolean;
  canReschedule: boolean;
  canDelete: boolean;
  dialogReady: boolean;
  selectMoreAction: ReturnType<typeof useBatchOverview>["selectMoreAction"];
}>();

const emit = defineEmits<{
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
      <BatchActionRow v-if="!entry || entry === 'volumes'">
        <template v-if="canOpen" #primary>
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            appearance="filled"
            variant="brand"
            :disabled="menuDisabled"
            :loading.prop="opening?.name === 'recipe'"
            @click="openRecipe"
          >
            {{ i18n.t("ui.export.open_recipe") }}
          </ha-button>
        </template>
        <template v-if="!entry" #more>
          <MoreActions
            :disabled="menuDisabled"
            :pending="exportPending || creationPending"
            @select="(action, trigger) => selectMoreAction(action, trigger, download, openCreation)"
          >
            <ha-dropdown-item value="export" :disabled="menuDisabled || running || exportPending">
              {{
                i18n.t(batch.completed_brew ? "ui.export.completed_batch" : "ui.export.batch_plan")
              }}
            </ha-dropdown-item>
            <ha-dropdown-item v-if="canCreate" value="create" :disabled="menuDisabled">{{
              i18n.t("ui.export.create")
            }}</ha-dropdown-item>
            <ha-dropdown-item v-if="canReschedule" value="reschedule" :disabled="menuDisabled">{{
              i18n.t("ui.planning.reschedule")
            }}</ha-dropdown-item>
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
        </template>
      </BatchActionRow>
    </template>
  </RecipeExportActions>
</template>
