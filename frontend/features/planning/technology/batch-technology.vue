<script setup lang="ts">
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../websocket/models.jsonschema";
import { processPresentation } from "./process-presentation";
import BatchGrainPlan from "./grain/batch-grain-plan.vue";
import BatchMashPh from "./mash-ph/batch-mash-ph.vue";
import BatchCoolingPlan from "./cooling/batch-cooling-plan.vue";
import TechnologySaveStatus from "./technology-save-status.vue";
import type { useGrainEditor } from "./grain/use-grain-editor";
import type { useMashPhEditor } from "./mash-ph/use-mash-ph-editor";
import type { useCoolingEditor } from "./cooling/use-cooling-editor";
import type { useTechnologyWrites } from "./use-technology-writes";

type Writes = ReturnType<typeof useTechnologyWrites>;
defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  idPresent: boolean;
  visible: boolean;
  grainEditor: ReturnType<typeof useGrainEditor>;
  mashPhEditor: ReturnType<typeof useMashPhEditor>;
  coolingEditor: ReturnType<typeof useCoolingEditor>;
  grainHeading: (element: HTMLElement | null) => void;
  editable: boolean;
  pending: boolean;
  reloadRequired: boolean;
  reloadDelegated?: boolean;
  review?: boolean;
  writing?: Writes["technologyFlight"]["value"];
  failure?: Writes["technologyFailure"]["value"];
}>();
const emit = defineEmits<{ discard: ["grain" | "mash_ph" | "cooling"]; retry: []; reload: [] }>();
const { hass } = useRecipeScreenUi();
</script>

<template>
  <div
    v-show="visible"
    :id="idPresent ? 'batch-panel-technology' : undefined"
    :role="idPresent ? 'tabpanel' : undefined"
    :aria-labelledby="idPresent ? 'batch-tab-technology' : undefined"
    :tabindex="idPresent ? 0 : undefined"
  >
    <slot />
    <BatchGrainPlan
      :batch="batch"
      :editor="grainEditor"
      :technology-editable="editable"
      :technology-failure="failure"
      :technology-review="review"
      :technology-flight="writing"
      :pending="pending"
      :grain-heading="grainHeading"
      :reload-required="reloadRequired"
      :reload-delegated="reloadDelegated"
      @reload="emit('reload')"
      @retry="emit('retry')"
      @discard="emit('discard', 'grain')"
    />
    <BatchMashPh
      v-if="processPresentation(batch).grain"
      :batch="batch"
      :editor="mashPhEditor"
      :technology-editable="editable"
      :technology-failure="failure"
      :technology-review="review"
      :technology-flight="writing"
      :pending="pending"
      @retry="emit('retry')"
      @discard="emit('discard', 'mash_ph')"
    />
    <BatchCoolingPlan
      v-if="processPresentation(batch).cooling"
      :batch="batch"
      :editor="coolingEditor"
      :technology-editable="editable"
      :technology-failure="failure"
      :technology-review="review"
      :pending="pending"
      @retry="emit('retry')"
      @discard="emit('discard', 'cooling')"
    />
    <slot name="hops" />
    <TechnologySaveStatus
      v-if="!editable && review && hass?.user"
      failure="uncertain"
      :disabled="pending"
      @retry="emit('retry')"
    />
    <slot name="actions" />
  </div>
</template>

<style scoped>
:deep(.technology-heading) {
  position: relative;
  /* ha-lint-disable-next-line ha-spacing -- Reserve the fixed 24px icon and the HA heading gap. */
  padding-inline-start: calc(24px + var(--ha-space-2, 8px));
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

:deep(.technology-heading > ha-icon) {
  position: absolute;
  inset-inline-start: 0;
  inset-block-start: calc((1lh - 24px) / 2);
}

#batch-panel-technology > :deep(section + section) {
  border-block-start: 1px solid var(--divider-color);
  margin-block-start: var(--ha-space-4, 16px);
}
</style>
