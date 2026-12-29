<script setup lang="ts">
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useTechnologyWrites } from "../use-technology-writes";
import TechnologySaveStatus from "../technology-save-status.vue";
import GrainPlan from "./grain-plan.vue";
import type { useGrainEditor } from "./use-grain-editor";

const props = defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  technologyEditable: boolean;
  pending: boolean;
  technologyReview?: boolean;
  technologyFailure?: ReturnType<typeof useTechnologyWrites>["technologyFailure"]["value"];
  editor: ReturnType<typeof useGrainEditor>;
  grainHeading: (element: HTMLElement | null) => void;
  grainSaving: boolean;
  reloadRequired: boolean;
  reloadDelegated?: boolean;
  technologyFlight?: ReturnType<typeof useTechnologyWrites>["technologyFlight"]["value"];
}>();
const emit = defineEmits<{ retry: []; discard: []; reload: [] }>();
const { i18n } = useRecipeScreenUi();
const {
  grainEdited,
  grainFinishing,
  grainEditorVersion,
  grainOutdated,
  grainRecipeRevision,
  savedGrain,
  changeGrain,
  editGrainDraft,
} = props.editor;
</script>

<template>
  <section
    v-if="batch?.edit_form || batch?.grain_snapshot"
    :aria-label="i18n.t('ui.planning.grain_preparation')"
  >
    <h3
      :ref="(element) => grainHeading(element as HTMLElement | null)"
      tabindex="-1"
      class="grain-heading"
    >
      {{ i18n.t("ui.planning.grain_preparation") }}
      <span v-if="grainSaving" role="status" :aria-label="i18n.t('ui.states.loading')"
        ><ha-spinner aria-hidden="true"
      /></span>
    </h3>
    <p v-if="grainOutdated" role="alert">
      {{ i18n.t("batch.messages.milling_selection_outdated") }}
    </p>
    <GrainPlan
      v-if="
        'recipe_id' in batch.batch.brew &&
        grainRecipeRevision !== undefined &&
        !batch.scaling_outdated
      "
      :key="`${batch.batch.brew.recipe_id}:${grainRecipeRevision}:${technologyEditable}:${grainEditorVersion}`"
      :recipe-id="batch.batch.brew.recipe_id"
      :recipe-revision="grainRecipeRevision"
      :scale="batch.batch.recipe_scale ?? 1"
      :saved="savedGrain"
      :editing="technologyEditable"
      :autosave="technologyEditable"
      :disabled="reloadRequired"
      :reload-delegated="reloadDelegated"
      @draft-change="editGrainDraft"
      @conditioning-active="grainFinishing = $event"
      @change="changeGrain"
      @reload="emit('reload')"
    >
      <template #discard>
        <ha-button
          v-if="grainEdited && !technologyFlight"
          appearance="plain"
          @click="emit('discard')"
        >
          {{ i18n.t("ui.actions.cancel") }}
        </ha-button>
      </template>
    </GrainPlan>
    <GrainPlan
      v-else-if="batch.grain_snapshot"
      :snapshot="batch.grain_snapshot"
      :saved="savedGrain"
    />
    <TechnologySaveStatus
      v-if="technologyEditable"
      :saving="false"
      :failure="
        technologyFailure?.group === 'grain'
          ? technologyFailure?.uncertain || technologyReview
            ? 'uncertain'
            : 'rejected'
          : undefined
      "
      :disabled="pending"
      @retry="emit('retry')"
      @discard="emit('discard')"
    />
  </section>
</template>

<style scoped>
.grain-heading {
  position: relative;
  padding-inline-end: calc(2 * var(--ha-space-4, 16px));
}

.grain-heading [role="status"] {
  position: absolute;
  inset-inline-end: 0;
  inset-block-start: 0;
}
</style>
