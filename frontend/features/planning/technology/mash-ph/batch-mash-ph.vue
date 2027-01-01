<script setup lang="ts">
import TechnologyHeadingIcon from "../technology-heading-icon.vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useTechnologyWrites } from "../use-technology-writes";
import TechnologySaveStatus from "../technology-save-status.vue";
import BreweryForm from "../../../../shared/forms/brewery-form.vue";
import MashPhReference from "../../../water/mash-ph-reference.vue";
import type { useMashPhEditor } from "./use-mash-ph-editor";

const props = defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  technologyEditable: boolean;
  pending: boolean;
  technologyReview?: boolean;
  technologyFailure?: ReturnType<typeof useTechnologyWrites>["technologyFailure"]["value"];
  editor: ReturnType<typeof useMashPhEditor>;
  technologyFlight?: ReturnType<typeof useTechnologyWrites>["technologyFlight"]["value"];
}>();
const emit = defineEmits<{ retry: []; discard: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const restoreIcon =
  "M13 3a9 9 0 0 0-9 9H1l4 4 4-4H6a7 7 0 1 1 7 7 7 7 0 0 1-4.9-2L6.7 18.4A9 9 0 1 0 13 3m-1 5v5l4.3 2.5.7-1.2-3.5-2.1V8z";

const {
  mashPhFormView,
  mashPhDraft,
  mashPhForm,
  savedMashPh,
  phNumber,
  phInputNumber,
  authorMashPh,
  phOrderError,
  invalidMashPh,
  restoreMashPhLabel,
  canRestoreMashPh,
  restoreMashPh,
  changeMashPh,
  leaveMashPh,
  completeMashPhOnEnter,
  saveMashPh,
  phEditorVersion,
} = props.editor;
</script>

<template>
  <section
    v-if="batch"
    :aria-label="i18n.t('ui.planning.mash_ph_target')"
    @focusout="leaveMashPh"
    @keydown.enter="completeMashPhOnEnter"
  >
    <div class="editor-heading">
      <h3 class="technology-heading">
        <TechnologyHeadingIcon kind="miscellaneous" />
        {{ i18n.t("ui.planning.mash_ph_target") }}
      </h3>
      <ha-icon-button
        v-if="technologyEditable && mashPhForm"
        :path="restoreIcon"
        :label="restoreMashPhLabel"
        :title="restoreMashPhLabel"
        :disabled.prop="!canRestoreMashPh"
        @pointerdown.prevent
        @click="restoreMashPh"
      />
    </div>
    <BreweryForm
      v-if="technologyEditable && mashPhForm && hass"
      :key="phEditorVersion"
      ref="mashPhFormView"
      inline
      short-pair
      :pair-error="phOrderError"
      :definition="mashPhForm"
      :format-number="phInputNumber"
      :hass="hass"
      :i18n="i18n"
      @change="changeMashPh"
      @number-text-change="changeMashPh"
      @confirm="saveMashPh"
    >
      <template #before-actions>
        <MashPhReference collapsible :points="authorMashPh" :number="phNumber" />
      </template>
    </BreweryForm>
    <p v-else>
      {{
        savedMashPh
          ? `${phNumber(savedMashPh.lower)}–${phNumber(savedMashPh.upper)}`
          : i18n.t("ui.planning.unknown")
      }}
    </p>
    <ha-button
      v-if="mashPhDraft && invalidMashPh && !technologyFlight"
      appearance="plain"
      @click="emit('discard')"
    >
      {{ i18n.t("ui.actions.cancel") }}
    </ha-button>
    <TechnologySaveStatus
      v-if="technologyEditable"
      :failure="
        technologyFailure?.group === 'mash_ph'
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
.editor-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  --ha-icon-button-size: 44px;
}

.editor-heading ha-icon-button {
  flex-shrink: 0;
}
</style>
