<script setup lang="ts">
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
  technologySaving: boolean;
  technologyFlight?: ReturnType<typeof useTechnologyWrites>["technologyFlight"]["value"];
}>();
const emit = defineEmits<{ retry: []; discard: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const {
  coolingFormView,
  savedCooling,
  prechillerSummary,
  coolingForm,
  changeCooling,
  coolingEditorVersion,
} = props.editor;
</script>

<template>
  <section v-if="batch" :aria-label="i18n.t('ui.planning.cooling')">
    <h3>{{ i18n.t("ui.planning.cooling") }}</h3>
    <BreweryForm
      v-if="technologyEditable && coolingForm && hass"
      :key="coolingEditorVersion"
      ref="coolingFormView"
      inline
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
      :saving="technologySaving && technologyFlight === 'cooling'"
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
