<script setup lang="ts">
import TechnologyHeadingIcon from "../technology-heading-icon.vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useTechnologyWrites } from "../use-technology-writes";
import TechnologySaveStatus from "../technology-save-status.vue";
import BreweryForm from "../../../../shared/forms/brewery-form.vue";
import type { useCoolingEditor } from "./use-cooling-editor";

const props = defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  technologyEditable: boolean;
  pending: boolean;
  technologyReview?: boolean;
  technologyFailure?: ReturnType<typeof useTechnologyWrites>["technologyFailure"]["value"];
  editor: ReturnType<typeof useCoolingEditor>;
}>();
const emit = defineEmits<{ retry: []; discard: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const {
  coolingFormView,
  savedCooling,
  prechillerSummary,
  coolingForm,
  hidePrechiller,
  changeCooling,
  coolingEditorVersion,
} = props.editor;
</script>

<template>
  <section v-if="batch" :aria-label="i18n.t('ui.planning.cooling')">
    <h3 class="technology-heading">
      <TechnologyHeadingIcon kind="cooling" />
      {{ i18n.t("ui.planning.cooling") }}
    </h3>
    <!-- Keep the HA switch registered and rendered before revealing its row. -->
    <BreweryForm
      v-if="technologyEditable && coolingForm && hass"
      :key="coolingEditorVersion"
      ref="coolingFormView"
      inline
      :hidden-fields="hidePrechiller ? ['use_prechiller'] : undefined"
      :definition="coolingForm"
      :hass="hass"
      :i18n="i18n"
      @change="changeCooling"
    />
    <ul v-else class="cooling-values">
      <li>
        {{ i18n.t("batch.fields.chiller_type") }}:
        {{
          savedCooling?.chiller_type
            ? i18n.t(`batch.chiller_types.${savedCooling.chiller_type}.title`)
            : i18n.t("ui.planning.chiller_unspecified")
        }}
      </li>
      <li>{{ i18n.t("batch.fields.use_prechiller") }}: {{ prechillerSummary }}</li>
    </ul>
    <TechnologySaveStatus
      v-if="technologyEditable"
      :failure="
        technologyFailure?.group === 'cooling' || (!technologyFailure && technologyReview)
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
.cooling-values {
  list-style: none;
  padding: 0;

  overflow-wrap: anywhere;
}
</style>
